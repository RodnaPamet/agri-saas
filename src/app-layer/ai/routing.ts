/**
 * AI task-routing policy (feat/ai-prod-routing).
 *
 * Maps a high-level TASK to a concrete MODEL TIER — which backend,
 * which model, the token budget, timeout, retry count, and an ordered
 * failover chain. This is the single place that decides "what does
 * `copilot-chat` run on?" so call sites stay declarative: they name a
 * task, not a model.
 *
 * Tiering philosophy:
 *   - Cheap, high-volume, low-stakes tasks (bulk classification, quick
 *     explanations) run on Claude Haiku.
 *   - Load-bearing reasoning (dosage calc, regulatory, long-horizon
 *     planning) runs on Claude Sonnet/Opus — correctness over cost.
 *   - Every tier has an ordered `failover` chain: if the primary
 *     target hard-fails, `completeWithRouting` retries on the next
 *     entry. A chain moves to another CLAUDE model, never to another
 *     company: a person agrees to one named provider
 *     (`AI_PROVIDER_NAME`), so an outage there is an outage here.
 *
 * The one other backend a route may name is `ollama`, the operator's own
 * machine, which keeps an install with no Anthropic key working. It is used
 * only while `AI_BASE_URL` really is the operator's own host (`isOwnHostUrl`).
 *
 * Entitlement gating: each tier carries an `AiTier`; before any model
 * call, `completeWithRouting` runs `assertAiTierAllowed(ctx, tier)`
 * so a FREE tenant cannot reach a premium-tier model even by naming a
 * premium task.
 */
import { createHash } from 'node:crypto';
import type { RequestContext } from '@/app-layer/types';
import { logger } from '@/lib/observability/logger';
import { traceOperation } from '@/lib/observability';
import { assertAiTierAllowed, type AiTier } from '@/lib/billing/entitlements';
import type { AiBudgetStatus } from './budget';
import { withAiBudget } from './budget-reservation';
import { estimateMessageTokens } from './token-estimate';
import { recordAiUsage } from './usage';
import { estimateCostMicros } from './cost';
import { recordAiCompletion } from '@/lib/observability/ai-metrics';
import { assertAiRateLimit } from '@/lib/rate-limit/aiRateLimit';
import { logEvent } from '@/app-layer/events/audit';
import { runInTenantContext } from '@/lib/db-context';
import {
    redactForExternal,
    rehydrate,
    isExternalBackend,
    type RedactionMap,
} from '@/lib/security/ai-redaction';
import {
    getCachedCompletion,
    setCachedCompletion,
    isCacheableCompletion,
    normalizeText,
} from '@/lib/cache/ai-cache';
import { AiProviderError } from './provider/openai-compatible-provider';
import { httpStatusOf, isProviderRejection } from './provider/error-status';
import { ClaudeProvider } from './provider/claude-provider';
import { OpenAiCompatibleProvider } from './provider/openai-compatible-provider';
import { isOwnHostUrl } from './provider/own-host';
import { spentUsage } from './provider/spent-usage';
import type {
    AiBackend,
    AiCompleteOptions,
    AiCompletion,
    AiProvider,
    AiUsage,
} from './provider/types';
import { env } from '@/env';

// ─── Task taxonomy ───────────────────────────────────────────────

/**
 * The set of routable tasks. Each maps to a tier in `TASK_TIER`.
 *
 *   copilot-chat      — interactive assistant chat (default reasoning).
 *   copilot-tool-select — the assistant's TOOL-PICKING rounds only (#2670).
 *                       Same tier as `copilot-chat`, cheaper model.
 *   spray-explanation — explain a spray/treatment recommendation.
 *   warning-explanation — «Обясни» beside a block's weather warning (#3773).
 *   dosage-calc       — compute a chemical dosage (load-bearing: wrong
 *                       numbers are dangerous → premium tier).
 *   regulatory        — regulatory / compliance reasoning (premium).
 *   long-horizon      — multi-step planning over a season (premium).
 *   cheap-bulk        — high-volume, low-stakes classification/tagging.
 */
export type AiTask =
    | 'copilot-chat'
    | 'copilot-tool-select'
    | 'spray-explanation'
    | 'warning-explanation'
    | 'dosage-calc'
    | 'regulatory'
    | 'long-horizon'
    | 'cheap-bulk'
    | 'rag-answer'
    | 'memory-extract';

/**
 * The backends a route may name: the provider the consent names, and the
 * operator's own machine. Narrower than `AiBackend` on purpose, so adding a
 * hosted third party to a chain is a compile error rather than a review
 * comment.
 */
export type AiRouteBackend = Extract<AiBackend, 'claude' | 'ollama'>;

/** One backend+model target in a route's primary/failover chain. */
export interface AiRouteTarget {
    backend: AiRouteBackend;
    model: string;
}

/** The resolved policy for a task. */
export interface AiRoute {
    /** Capability/entitlement tier — gated against the tenant's plan. */
    tier: AiTier;
    /** Primary backend to try first. */
    backend: AiRouteBackend;
    /** Primary model id. */
    model: string;
    /** Token budget for the completion. */
    maxTokens: number;
    /** Per-attempt timeout in ms (AbortController). */
    timeoutMs: number;
    /** Transient-failure retries on the SAME target before failover. */
    retries: number;
    /**
     * Ordered failover chain tried after the primary (and its retries)
     * hard-fail. Each entry is a distinct model.
     */
    failover: AiRouteTarget[];
}

// ─── Tier model targets ──────────────────────────────────────────
//
// Models per tier, by canonical Anthropic id.

const CLAUDE_HAIKU = 'claude-haiku-4-5';
const CLAUDE_SONNET = 'claude-sonnet-4-6';
const CLAUDE_OPUS = 'claude-opus-4-8';

/**
 * The route table. The primary target on every tier is native Claude
 * (prompt caching + tool-use), and every tier fails over to a different
 * Claude model.
 */
const ROUTES: Record<AiTask, AiRoute> = {
    /*
     * The two routes below exist because `getAiProvider()` was a SECOND AI
     * path beside this one (#2765). Both callers gated their spend and neither
     * RECORDED it: `recordAiUsage` is reached only from `completeWithRouting`,
     * so their tokens never entered `AiUsageEvent` — the table
     * `getAiTokensUsedThisMonth` sums, which is the total their own gate
     * compares against. A gate reading a counter its own path never
     * increments. Routing them fixes the ledger and gains failover with it.
     *
     * `tier: 'cheap'` on both, DELIBERATELY, and not because the work is
     * cheap. The tier is the ENTITLEMENT, gated by `assertAiTierAllowed`
     * against `PLAN_AI_TIER_CEILING`, where FREE's ceiling is 'cheap' and
     * every other plan's is 'premium'. Neither caller is tier-gated today, so
     * 'standard' — the semantically tidy label — would NEWLY refuse a FREE
     * tenant who can use RAG right now. The model is chosen separately, which
     * is what lets the entitlement stay open while the model stays good.
     *
     * The `ollama` failover is what keeps a SELF-HOSTED install working, and
     * it is not decoration. `providerForTarget`'s claude branch THROWS without
     * `ANTHROPIC_API_KEY`, and `memory-extractor`'s docblock chose
     * `getAiProvider()` precisely so that a deployment with no Anthropic key
     * still gets memory — "self-hosted is the deployment that ships".
     * That target uses `env.AI_BASE_URL`, so
     * a keyless install hard-fails the primary and lands on its own host with
     * its own `AI_MODEL`. The property the docblock protects is preserved by
     * the chain rather than by the second path.
     */
    'rag-answer': {
        tier: 'cheap',
        backend: 'claude',
        model: CLAUDE_SONNET,
        maxTokens: 2048,
        timeoutMs: 60_000,
        retries: 1,
        failover: [
            { backend: 'claude', model: CLAUDE_HAIKU },
            { backend: 'ollama', model: env.AI_MODEL },
        ],
    },
    /*
     * Memory extraction — unattended, every 15 minutes, over ended
     * conversations. Haiku on the primary: it is background work with a
     * structured output and no reader waiting, which is the owner's call
     * (2026-11-06) on the two-tier split. Sonnet sits in the failover chain so
     * a Haiku refusal or outage degrades to the better model rather than to
     * nothing.
     *
     * 45s rather than the chat 60s: a run processes conversations in a loop
     * and a slow one should yield the slot, since the row stays UNSTAMPED and
     * the next quarter-hour picks it up.
     */
    'memory-extract': {
        tier: 'cheap',
        backend: 'claude',
        model: CLAUDE_HAIKU,
        maxTokens: 1024,
        timeoutMs: 45_000,
        retries: 1,
        failover: [
            { backend: 'claude', model: CLAUDE_SONNET },
            { backend: 'ollama', model: env.AI_MODEL },
        ],
    },
    /*
     * «Обясни» on a block's warning (#3773) — a short answer over a dozen
     * figures the server already judged, with a farmer waiting for it.
     *
     * `tier: 'cheap'` for the reason above: the tier is the ENTITLEMENT, and a
     * FREE farm may ask. Claude only, both targets: the consent screen names
     * that provider, so this must never fail over to another one.
     *
     * The whole chain must finish inside the page's wait
     * (`WARNING_EXPLANATION_CLIENT_TIMEOUT_MS`): two answers (one corrected
     * retry) × two targets × 15 s is 60 s. At 45 s and one retry it was six
     * minutes, and the page gave up at 20 s with an English error.
     */
    'warning-explanation': {
        tier: 'cheap',
        backend: 'claude',
        model: CLAUDE_HAIKU,
        maxTokens: 1024,
        timeoutMs: 15_000,
        retries: 0,
        failover: [{ backend: 'claude', model: CLAUDE_SONNET }],
    },
    // Interactive chat — standard reasoning on Sonnet, fail over to Haiku.
    'copilot-chat': {
        tier: 'standard',
        backend: 'claude',
        model: CLAUDE_SONNET,
        maxTokens: 4096,
        timeoutMs: 60_000,
        retries: 1,
        failover: [
            { backend: 'claude', model: CLAUDE_HAIKU },
        ],
    },
    /*
     * The assistant's TOOL-PICKING rounds — #2670 item 2.
     *
     * One answered question is two provider calls: the first picks a tool and
     * emits ~160 completion tokens, the second does the reasoning and emits
     * ~500. Running the picker on Haiku is the issue's biggest single lever.
     *
     * ## Why a TASK and not a per-call model override
     *
     * `tier` gates entitlements — `completeWithRouting` runs
     * `assertAiTierAllowed(ctx, tier)` so a FREE tenant cannot reach a
     * premium model by naming a premium task. A per-call override would put a
     * second model-choosing mechanism beside the one that carries the tier,
     * and the cheap path is exactly where a bypass would not be noticed.
     *
     * This keeps `tier: 'standard'` — identical to `copilot-chat` — so the
     * gate is unchanged BY CONSTRUCTION rather than by remembering to apply
     * it. Nothing about who may use the assistant moves; only which model
     * reads the question to decide which tool to call.
     *
     * ## The failover is INVERTED relative to copilot-chat, deliberately
     *
     * `copilot-chat` degrades Sonnet -> Haiku. This one
     * escalates Haiku -> Sonnet, because a tool-picking round that Haiku
     * cannot complete is better answered by the stronger model than refused:
     * the whole turn depends on getting a tool call out of it, and the
     * fallback costs one question's latency rather than the answer.
     *
     * ## What is NOT measured, stated rather than implied
     *
     * Whether Haiku picks the SAME tools as Sonnet. There is no eval harness
     * for tool choice in this repo, so the quality axis is unverified — and a
     * wrongly chosen tool can produce a confidently wrong answer rather than a
     * visible failure. Two things bound that risk: the ANSWER still runs on
     * Sonnet, so reasoning quality is untouched and only the choice moves; and
     * reverting is this one table entry plus the route's wiring, which is why
     * it is shaped as a single declarative entry.
     */
    'copilot-tool-select': {
        tier: 'standard',
        backend: 'claude',
        model: CLAUDE_HAIKU,
        // Lower than `copilot-chat`'s 4096: this call emits a tool call, not
        // prose. Measured at ~160 completion tokens.
        maxTokens: 1024,
        timeoutMs: 30_000,
        retries: 1,
        failover: [
            { backend: 'claude', model: CLAUDE_SONNET },
        ],
    },
    // Spray explanation — cheap/standard; Haiku is plenty, fail over to
    // Sonnet.
    'spray-explanation': {
        tier: 'standard',
        backend: 'claude',
        model: CLAUDE_HAIKU,
        maxTokens: 2048,
        timeoutMs: 45_000,
        retries: 1,
        failover: [{ backend: 'claude', model: CLAUDE_SONNET }],
    },
    // Dosage — premium; correctness critical → Opus, fail over to
    // Sonnet (still strong).
    'dosage-calc': {
        tier: 'premium',
        backend: 'claude',
        model: CLAUDE_OPUS,
        maxTokens: 4096,
        timeoutMs: 90_000,
        retries: 2,
        failover: [
            { backend: 'claude', model: CLAUDE_SONNET },
        ],
    },
    // Regulatory — premium; same shape as dosage.
    regulatory: {
        tier: 'premium',
        backend: 'claude',
        model: CLAUDE_OPUS,
        maxTokens: 8192,
        timeoutMs: 120_000,
        retries: 2,
        failover: [
            { backend: 'claude', model: CLAUDE_SONNET },
        ],
    },
    // Long-horizon planning — premium; large token budget + long
    // timeout for multi-step reasoning.
    'long-horizon': {
        tier: 'premium',
        backend: 'claude',
        model: CLAUDE_OPUS,
        maxTokens: 16_384,
        timeoutMs: 180_000,
        retries: 1,
        failover: [{ backend: 'claude', model: CLAUDE_SONNET }],
    },
    // Cheap bulk — Haiku for high volume, fail over to Sonnet.
    'cheap-bulk': {
        tier: 'cheap',
        backend: 'claude',
        model: CLAUDE_HAIKU,
        maxTokens: 1024,
        timeoutMs: 30_000,
        retries: 1,
        failover: [{ backend: 'claude', model: CLAUDE_SONNET }],
    },
};

/**
 * Every task's route, for the guard that holds the table to the contracted
 * provider (`tests/unit/ai-routing-contracted-provider.test.ts`): every target
 * is native Claude — the provider the AI consent screen names — or the
 * operator's own host, which `providerForTarget` refuses unless `AI_BASE_URL`
 * is local.
 */
export function routeTable(): Readonly<Record<AiTask, AiRoute>> {
    return ROUTES;
}

/** Resolve the routing policy for a task. */
export function routeTask(task: AiTask): AiRoute {
    const route = ROUTES[task];
    if (!route) {
        throw new AiProviderError('openai-compatible', `No route configured for AI task "${task}".`);
    }
    return route;
}

// ─── Provider construction per target ────────────────────────────

/**
 * Build the provider for a route target: ClaudeProvider for `claude`, the
 * operator's own OpenAI-compatible host for `ollama`.
 *
 * This is the ONE place a routed prompt gets a destination, so the rule about
 * where it may go is held here rather than in the table: the own-host target
 * refuses while `AI_BASE_URL` names somebody else's service. A refusal here is
 * a skipped target, not a failed request: the loop below moves on.
 */
export function providerForTarget(target: AiRouteTarget): AiProvider {
    if (target.backend === 'claude') {
        const apiKey = env.ANTHROPIC_API_KEY;
        if (!apiKey) {
            throw new AiProviderError('claude', 'Claude route target requires ANTHROPIC_API_KEY.');
        }
        return new ClaudeProvider({
            apiKey,
            model: target.model,
            baseURL: env.ANTHROPIC_BASE_URL,
        });
    }

    if (!isOwnHostUrl(env.AI_BASE_URL)) {
        throw new AiProviderError(
            'ollama',
            'The local route target requires AI_BASE_URL to be a host on this machine or network.',
        );
    }
    return new OpenAiCompatibleProvider({
        backend: 'ollama',
        baseURL: env.AI_BASE_URL,
        apiKey: env.AI_API_KEY,
        model: target.model,
        embedModel: env.AI_EMBED_MODEL,
    });
}

// ─── Orchestrated completion ─────────────────────────────────────

/**
 * Whether an error is transient (worth a same-target retry) vs hard
 * (move to failover). Timeouts/aborts and 429/5xx-ish failures are
 * transient; everything else triggers failover.
 */
function isTransient(err: unknown): boolean {
    if (err instanceof Error) {
        const msg = err.message.toLowerCase();
        if (msg.includes('timeout') || msg.includes('aborted') || msg.includes('econnreset')) return true;
        // OpenAI/Anthropic SDK errors carry a numeric `status`. Read through
        // the shared helper so this and the halt-code decision in the stream
        // route cannot disagree about where the status lives (#2655).
        const status = httpStatusOf(err);
        if (status !== undefined && (status === 429 || status >= 500)) return true;
    }
    return false;
}

/**
 * Run a single completion against one target with a per-attempt
 * timeout. If the caller passed a `signal`, it is linked so a client
 * abort cancels the upstream request; the timeout fires its own abort.
 */
async function completeOnce<T>(
    provider: AiProvider,
    opts: AiCompleteOptions<T>,
    model: string,
    maxTokens: number,
    timeoutMs: number,
    callerSignal: AbortSignal | undefined,
): Promise<AiCompletion<T>> {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(new Error('routing timeout')), timeoutMs);

    // Link the caller's signal so a client disconnect aborts too.
    const onCallerAbort = () => timeoutController.abort(new Error('aborted by caller'));
    if (callerSignal) {
        if (callerSignal.aborted) timeoutController.abort(new Error('aborted by caller'));
        else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }

    try {
        return await provider.complete<T>({
            ...opts,
            model,
            maxTokens: opts.maxTokens ?? maxTokens,
            signal: timeoutController.signal,
        });
    } finally {
        clearTimeout(timer);
        if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
}

// ─── Guardrail helpers ───────────────────────────────────────────

/**
 * sha256 of the normalised prompt — the correlation key stored in the
 * usage ledger + the audit row. NEVER the raw prompt itself.
 */
function computePromptHash(opts: AiCompleteOptions<unknown>): string {
    const normalised = opts.messages
        .map((m) => `${m.role}:${normalizeText(m.content)}`)
        .join('\n');
    return createHash('sha256').update(normalised).digest('hex');
}

/** Whether a LOCAL (ollama) backend is configured + reachable per env. */
function localBackendConfigured(): boolean {
    // The ADDRESS decides, not `AI_BACKEND`: that defaults to 'ollama', so it
    // says "local" for a hosted base URL too. Best-effort — we don't probe the
    // socket here; an unreachable local backend fails over.
    return isOwnHostUrl(env.AI_BASE_URL);
}

/**
 * Order the route targets, applying the "prefer local for sensitive
 * content" policy: when the request is sensitive (caller-flagged OR PII
 * was detected) AND a local backend is configured, a local target is
 * tried FIRST — data stays on the box. Precedence:
 *   1. sensitive + local configured  → local target leads, then the
 *      route's own chain (failover preserved).
 *   2. otherwise                      → the route's natural order.
 * Best-effort: if the local target hard-fails, the existing failover
 * chain still runs, so this never breaks resilience.
 */
function orderTargets(route: AiRoute, preferLocal: boolean): AiRouteTarget[] {
    const natural: AiRouteTarget[] = [
        { backend: route.backend, model: route.model },
        ...route.failover,
    ];
    if (!preferLocal) return natural;
    const localTarget: AiRouteTarget = { backend: 'ollama', model: env.AI_MODEL };
    // Local first, then the natural chain (deduped against the local one).
    return [
        localTarget,
        ...natural.filter((t) => t.backend !== 'ollama'),
    ];
}

/**
 * Route a task to its tier and run the completion with the full guardrail
 * pipeline: rate-limit + budget gate, PII redaction for external calls,
 * response caching, per-attempt timeout, transient-retry + failover to
 * another Claude model, then usage-ledger + cost + OTel span/metrics + immutable audit.
 *
 * Order of operations:
 *   1. Rate-limit the (tenant, user) — throws 429 if exceeded.
 *   2. Resolve the route + gate the tier against the plan (403 if denied).
 *   3. Assert the monthly token budget (403 hard-stop; soft-warn annotated).
 *   4. Response-cache lookup (deterministic, non-streaming, non-tool calls).
 *   5. Walk the (optionally local-preferred) target chain. For EXTERNAL
 *      targets, redact PII before the call + rehydrate the response after.
 *   6. On success: cache, record usage + cost, emit span/metrics, write the
 *      immutable AI_COMPLETION audit entry (promptHash only — never the
 *      prompt). On total failure, throw the last error.
 *
 * Backward compatible — the required signature is unchanged; all new
 * behaviour is driven by route config + the optional opts fields.
 */
export async function completeWithRouting<T = unknown>(
    ctx: RequestContext,
    task: AiTask,
    opts: AiCompleteOptions<T>,
): Promise<AiCompletion<T>> {
    // 1. Rate limit (no-op when bypassed / fails open on limiter outage).
    await assertAiRateLimit(ctx);

    const route = routeTask(task);

    // 2. Entitlement tier gate — cheap denial before any model call.
    await assertAiTierAllowed(ctx, route.tier);

    // 3. Monthly token budget — hard-stop at limit, soft-warn near it. Held
    //    for the length of the call, so calls started together count each other.
    const estimatedTokens =
        estimateMessageTokens(opts.messages) +
        Math.min(opts.maxTokens ?? route.maxTokens, route.maxTokens);
    return withAiBudget(ctx, estimatedTokens, (budget) =>
        completeWithinBudget(ctx, task, route, opts, budget),
    );
}

/** Steps 4 onwards of `completeWithRouting`, with the budget already held. */
async function completeWithinBudget<T>(
    ctx: RequestContext,
    task: AiTask,
    route: ReturnType<typeof routeTask>,
    opts: AiCompleteOptions<T>,
    budget: AiBudgetStatus,
): Promise<AiCompletion<T>> {
    if (budget.softWarn) {
        logger.warn('ai budget soft-warn: tenant nearing monthly token cap', {
            component: 'ai',
            task,
            used: budget.used,
            limit: budget.limit ?? undefined,
        });
    }

    const promptHash = computePromptHash(opts);
    // Clamp the caller's maxTokens to the route ceiling (per-request guard).
    const clampedOpts: AiCompleteOptions<T> = {
        ...opts,
        maxTokens: Math.min(opts.maxTokens ?? route.maxTokens, route.maxTokens),
    };

    const started = Date.now();

    return traceOperation(
        'ai.completion',
        {
            'ai.task': task,
            'ai.tier': route.tier,
            'ai.model': route.model,
            'ai.backend': route.backend,
            'ai.budget.soft_warn': budget.softWarn,
        },
        async () => {
            // 4. Response cache (model-keyed; primary route model). Only for
            //    deterministic, non-streaming, non-tool calls.
            const primaryModel = route.model;
            if (isCacheableCompletion(clampedOpts)) {
                const cached = await getCachedCompletion<T>(ctx.tenantId, primaryModel, task, clampedOpts);
                if (cached && (clampedOpts.cacheIf?.(cached) ?? true)) {
                    await finishCompletion(ctx, {
                        task,
                        tier: route.tier,
                        model: primaryModel,
                        backend: route.backend,
                        usage: cached.usage,
                        latencyMs: Date.now() - started,
                        cacheHit: true,
                        promptHash,
                        citations: clampedOpts.citations,
                    });
                    opts.onAnswered?.({ model: primaryModel, cacheHit: true, usage: cached.usage });
                    return cached;
                }
            }

            // Decide local-preference up front: caller-flagged sensitive OR
            // PII detected in any message (probe with a throwaway redaction).
            const probe = redactForExternal(clampedOpts.messages, {
                sensitiveTerms: clampedOpts.sensitiveTerms,
            });
            const piiDetected = Object.keys(probe.map).length > 0;
            const preferLocal =
                (clampedOpts.sensitive === true || piiDetected) && localBackendConfigured();

            const targets = orderTargets(route, preferLocal);
            let lastError: unknown;
            /**
             * The most DIAGNOSTIC failure, which is not the most recent one
             * (#2655).
             *
             * `lastError` is overwritten on every attempt, so the error that
             * escapes is whichever target happened to be tried LAST. During the
             * #2654 outage that masked the cause: claude refused with a 400
             * naming a malformed message history, then `ollama` and
             * `openrouter` were tried and failed to connect — because this
             * deployment runs no ollama container and holds no openrouter key —
             * so the error that reached the stream route was a connection
             * failure, and the farmer was told the model could not be reached.
             *
             * A 4xx means a provider was REACHED and rejected what we sent, so
             * it is about OUR request and survives. A connection failure to a
             * target that may not be configured at all is about the
             * deployment's shape and says nothing about the question.
             *
             * The FIRST rejection wins rather than the last, so the primary
             * target's verdict is not overwritten by a fallback complaining
             * about a request shape it never supported.
             *
             * The tradeoff, stated because it is real: if the primary fails 5xx
             * and a fallback then rejects with 4xx, the fallback's complaint is
             * what gets reported. That is still a true statement about a
             * request we sent, and the alternative — reporting the connection
             * failure — is the behaviour this exists to fix.
             */
            let rejectionError: unknown;
            const noteFailure = (err: unknown) => {
                lastError = err;
                if (rejectionError === undefined && isProviderRejection(err)) rejectionError = err;
            };

            for (let t = 0; t < targets.length; t++) {
                const target = targets[t];
                let provider: AiProvider;
                try {
                    provider = providerForTarget(target);
                } catch (err) {
                    noteFailure(err);
                    logger.warn('ai routing target unavailable, trying next', {
                        component: 'ai',
                        task,
                        backend: target.backend,
                        model: target.model,
                        error: err instanceof Error ? err.message : String(err),
                    });
                    continue;
                }

                // PII redaction — only for EXTERNAL backends; local keeps
                // data on the box (skip). Rehydrate the response after.
                const external = isExternalBackend(target.backend);
                let callOpts = clampedOpts;
                let map: RedactionMap = {};
                if (external) {
                    const red = redactForExternal(clampedOpts.messages, {
                        sensitiveTerms: clampedOpts.sensitiveTerms,
                    });
                    map = red.map;
                    callOpts = { ...clampedOpts, messages: red.messages };
                }

                for (let attempt = 0; attempt <= route.retries; attempt++) {
                    /*
                     * Incremental text, rehydrated — #2670 item 4.
                     *
                     * Installed PER ATTEMPT, which is the whole reason it is
                     * declared inside this loop: a retry starts the model's
                     * text again, so an accumulator shared across attempts
                     * would concatenate two answers.
                     *
                     * The restart is DECLARED, by reporting an empty
                     * cumulative before the attempt runs — never inferred
                     * from the next value being shorter. That inference is
                     * what this comment claimed for a day and it is wrong in
                     * the one direction that corrupts an answer: a fresh
                     * attempt whose FIRST delta is longer than everything the
                     * previous attempt released reads as GROWTH, so the
                     * caller appends a mid-sentence slice of the new answer
                     * to the old one and never learns to discard. Deltas here
                     * are chunks, not characters, so clearing that bar takes
                     * one ordinary chunk after a short preamble.
                     *
                     * It costs nothing when there is nothing to discard: an
                     * empty cumulative releases no text, so the caller emits
                     * no event and only carries the flag.
                     *
                     * Rehydrated here and nowhere else, because `map` is built
                     * per target in this function and is not visible to the
                     * caller — and because a placeholder can straddle a delta
                     * boundary, so only the ACCUMULATION is safe to rehydrate.
                     */
                    let streamedRaw = '';
                    opts.onTextProgress?.('');
                    const attemptOpts: AiCompleteOptions<T> = opts.onTextProgress
                        ? {
                              ...callOpts,
                              stream: true,
                              onTextDelta: (delta) => {
                                  streamedRaw += delta;
                                  opts.onTextProgress?.(
                                      external ? rehydrate(streamedRaw, map) : streamedRaw,
                                  );
                              },
                          }
                        : callOpts;
                    try {
                        const raw = await completeOnce<T>(
                            provider,
                            attemptOpts,
                            target.model,
                            route.maxTokens,
                            route.timeoutMs,
                            opts.signal,
                        );

                        // Rehydrate placeholders in the response for external calls.
                        const result = external ? rehydrateCompletion(raw, map) : raw;

                        // Cache (best-effort; keyed on the PRIMARY route model so
                        // a failover answer still primes the canonical key) —
                        // unless the caller will refuse this answer.
                        if (opts.cacheIf?.(result) ?? true) {
                            await setCachedCompletion(ctx.tenantId, primaryModel, task, clampedOpts, result);
                        }

                        await finishCompletion(ctx, {
                            task,
                            tier: route.tier,
                            model: target.model,
                            backend: target.backend,
                            usage: result.usage,
                            latencyMs: Date.now() - started,
                            cacheHit: false,
                            promptHash,
                            citations: clampedOpts.citations,
                        });

                        opts.onAnswered?.({ model: target.model, cacheHit: false, usage: result.usage });
                        return result;
                    } catch (err) {
                        noteFailure(err);
                        // A call that was stopped or gave an unusable answer
                        // still cost its tokens, so it counts toward the month
                        // like any other. Retries included: each is its own call.
                        const spent = spentUsage(err);
                        if (spent) {
                            await finishCompletion(ctx, {
                                task,
                                tier: route.tier,
                                model: target.model,
                                backend: target.backend,
                                usage: spent,
                                latencyMs: Date.now() - started,
                                cacheHit: false,
                                promptHash,
                                failed: true,
                            });
                        }
                        const transient = isTransient(err);
                        const moreRetries = attempt < route.retries;
                        const moreTargets = t < targets.length - 1;

                        logger.warn('ai routing attempt failed', {
                            component: 'ai',
                            task,
                            backend: target.backend,
                            model: target.model,
                            attempt,
                            transient,
                            willRetry: transient && moreRetries,
                            willFailover: (!transient || !moreRetries) && moreTargets,
                            error: err instanceof Error ? err.message : String(err),
                        });

                        if (opts.signal?.aborted) throw err;
                        if (transient && moreRetries) continue;
                        break;
                    }
                }
            }

            // All targets failed — record the failure metric, then throw.
            recordAiCompletion({
                task,
                model: route.model,
                backend: route.backend,
                costMicros: 0,
                latencyMs: Date.now() - started,
                cacheHit: false,
                outcome: 'error',
            });

            // The rejection if there was one, else the most recent failure.
            const reported = rejectionError ?? lastError;
            throw reported instanceof Error
                ? reported
                : new AiProviderError(route.backend, `All routing targets failed for task "${task}".`);
        },
    );
}

/** Rehydrate PII placeholders in a completion's text + parsed JSON. */
function rehydrateCompletion<T>(completion: AiCompletion<T>, map: RedactionMap): AiCompletion<T> {
    if (Object.keys(map).length === 0) return completion;
    const text = rehydrate(completion.text, map);
    const result: AiCompletion<T> = { ...completion, text };
    // `parsed` is structured output — restore placeholders inside it by
    // round-tripping its JSON string form.
    if (completion.parsed !== undefined) {
        try {
            const restored = rehydrate(JSON.stringify(completion.parsed), map);
            result.parsed = JSON.parse(restored) as T;
        } catch {
            // Non-serialisable parsed value — leave as-is (text is rehydrated).
        }
    }
    return result;
}

interface FinishInput {
    task: AiTask;
    tier: AiTier;
    model: string;
    backend: AiBackend;
    usage: AiUsage | undefined;
    latencyMs: number;
    cacheHit: boolean;
    promptHash: string;
    citations?: unknown;
    /** The call was paid for and gave no answer. */
    failed?: boolean;
}

/**
 * What every PAID call leaves behind, answered or not: cost estimate, span attributes, metrics, usage
 * ledger, immutable audit. Best-effort for the side-channels — a failed
 * ledger/audit write must NOT fail the user's already-computed completion.
 */
async function finishCompletion(ctx: RequestContext, input: FinishInput): Promise<void> {
    const usage = input.usage ?? {
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: true,
    };
    // Cache hits cost nothing NEW (the original answer was already paid for).
    const costMicros = input.cacheHit ? 0 : estimateCostMicros(input.model, usage);

    // Span attributes on the active ai.completion span.
    try {
        const { trace } = await import('@opentelemetry/api');
        trace.getActiveSpan()?.setAttributes({
            'ai.model': input.model,
            'ai.backend': input.backend,
            'ai.tokens.prompt': usage.promptTokens,
            'ai.tokens.completion': usage.completionTokens,
            'ai.tokens.total': usage.totalTokens,
            'ai.cost_micros': costMicros,
            'ai.latency_ms': input.latencyMs,
            'ai.cache_hit': input.cacheHit,
            // PROMPT cache, which is not `ai.cache_hit` — see the log below.
            ...(usage.cacheReadTokens !== undefined
                ? { 'ai.tokens.cache_read': usage.cacheReadTokens }
                : {}),
            ...(usage.cacheWriteTokens !== undefined
                ? { 'ai.tokens.cache_write': usage.cacheWriteTokens }
                : {}),
        });
    } catch {
        // OTel absent — span attrs are best-effort.
    }

    /**
     * The PROMPT cache, reported so a hit RATE is computable — #2669.
     *
     * This is NOT `cacheHit`, and conflating the two is the trap this comment
     * exists for: `cacheHit` means the Redis RESPONSE cache (no provider call
     * happened at all), while these are Anthropic's prompt-prefix cache inside
     * a call that did happen. One is "we did not ask the model"; the other is
     * "we asked, and it did not have to re-read the system prompt and tool
     * definitions".
     *
     * A LOG LINE rather than a new instrument, deliberately: this deployment
     * runs no OTel→Prometheus→Alertmanager pipeline, so a histogram reaches
     * nobody while a structured log line does (the container ships structured
     * logs since #1940). The span attributes above are set anyway, for the day
     * that pipeline exists.
     *
     * Skipped entirely when the provider reported nothing, because `undefined`
     * and `0` mean different things here — "we cannot tell" versus "we asked
     * and there was no hit" — and a rate averaged over the first is a fiction.
     * `cache_control` was once silently inert after a rename mangled it and the
     * API ignored the unknown field; the only reason that was survivable is
     * that nothing depended on it, and the point of this line is to make the
     * next occurrence visible rather than survivable.
     */
    if (usage.cacheReadTokens !== undefined) {
        const fullRate = usage.promptTokens;
        const cached = usage.cacheReadTokens;
        const written = usage.cacheWriteTokens ?? 0;
        logger.info('ai.prompt_cache', {
            component: 'ai',
            task: input.task,
            model: input.model,
            backend: input.backend,
            promptTokensFullRate: fullRate,
            cacheReadTokens: cached,
            cacheWriteTokens: written,
            // The reading, so nobody has to recompute it from three numbers:
            // what share of the prompt the model did not have to re-read.
            cacheReadShare:
                cached + fullRate > 0 ? Math.round((cached / (cached + fullRate)) * 100) : 0,
        });
    }

    // Metrics. A failed attempt has none: the instrument counts completions,
    // and a turn whose every target failed is already counted once by its caller.
    if (!input.failed) {
        recordAiCompletion({
            task: input.task,
            model: input.model,
            backend: input.backend,
            usage,
            costMicros,
            latencyMs: input.latencyMs,
            cacheHit: input.cacheHit,
            outcome: 'success',
        });
    }

    // Usage ledger (RLS-scoped insert) — best-effort.
    try {
        await recordAiUsage(ctx, {
            task: input.task,
            model: input.model,
            backend: input.backend,
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            totalTokens: usage.totalTokens,
            costMicros,
            cacheHit: input.cacheHit,
            promptHash: input.promptHash,
        });
    } catch (err) {
        logger.error('ai usage ledger write failed (non-fatal)', {
            component: 'ai',
            task: input.task,
            error: err instanceof Error ? err.message : String(err),
        });
    }

    // Immutable audit — promptHash ONLY, never the raw prompt/PII.
    try {
        const data: Record<string, unknown> = {
            model: input.model,
            task: input.task,
            backend: input.backend,
            tier: input.tier,
            promptHash: input.promptHash,
            totalTokens: usage.totalTokens,
            costMicros,
            cacheHit: input.cacheHit,
            ...(input.failed ? { outcome: 'failed' } : {}),
        };
        if (input.citations !== undefined) data.citations = input.citations;
        await runInTenantContext(ctx, (db) =>
            logEvent(db, ctx, {
                action: 'AI_COMPLETION',
                entityType: 'AiCall',
                entityId: input.promptHash,
                detailsJson: { category: 'custom', action: 'AI_COMPLETION', data },
            }),
        );
    } catch (err) {
        logger.error('ai completion audit write failed (non-fatal)', {
            component: 'ai',
            task: input.task,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
