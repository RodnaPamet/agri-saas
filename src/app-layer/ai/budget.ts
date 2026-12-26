/**
 * Per-tenant+plan AI token budget (feat/ai-guardrails).
 *
 * A MONTHLY (current-UTC-month) cap on total AI tokens, layered on top of
 * the existing entitlement machinery (`src/lib/billing/entitlements.ts`):
 *   • the limit comes from `getLimit(plan, 'ai_tokens')`, or the smaller
 *     allowance of a farm that is not verified (`farmLimit` below),
 *   • the used amount is the SUM of `AiUsageEvent.totalTokens` this month,
 *   • self-hosted / ENTERPRISE (null limit) never blocks.
 *
 * Two thresholds:
 *   • HARD-STOP — `used >= limit` → throws
 *     `codedForbidden('AI_BUDGET_EXCEEDED', …, { plan, limit, used })`, so
 *     `withApiErrorHandling` surfaces it without new plumbing and
 *     `localizeErrorPayload` replaces the message from `errors.
 *     AI_BUDGET_EXCEEDED` in the reader's own language.
 *
 *     This said `forbidden('ai_budget_exceeded…')` until 2026-10-31, which was
 *     the shape before #1645 coded it and is the shape a client reading this
 *     docblock would have built for: a `code` of `FORBIDDEN` with the real
 *     code buried in a message. agrent-ios built exactly that and asked for
 *     the coded form, which had already existed for weeks. A stale docblock
 *     about an ERROR SHAPE costs a client a wrong branch, so the line is
 *     corrected rather than deleted.
 *   • SOFT-WARN — `used >= 0.8 * limit` → does NOT block; returns
 *     `softWarn:true` so the caller can annotate the span / log / surface a
 *     "running low" hint.
 *
 * Per-REQUEST size is already capped by the route's `maxTokens`
 * (`completeWithRouting`); this is the cumulative monthly guard. The two
 * are complementary: maxTokens bounds one call, the budget bounds the month.
 *
 * This function alone sums only calls that have FINISHED. A completion goes
 * through `withAiBudget` (`budget-reservation.ts`), which also counts the ones
 * still running.
 *
 * Embedding paths reach a provider without going through routing; they call
 * `assertAiSpendAllowed` below, which applies the same limits (#1345).
 */
import type { RequestContext } from '@/app-layer/types';
import { env } from '@/env';
import { isPlatformTenant, isPlatformTenantConfigured } from '@/lib/auth/platform-support';
import { codedForbidden } from '@/lib/errors/types';
import { prisma } from '@/lib/prisma';
import { isFarmVerified } from '@/lib/farm-identity/verification-status';
import {
    getEffectivePlan,
    getLimit,
    getAiTokensUsedThisMonth,
    getBillingMode,
    type BillingMode,
} from '@/lib/billing/entitlements';
import { assertDeploymentAiBudget } from './deployment-budget';

/** Fraction of the limit at which the soft warning trips. */
const SOFT_WARN_RATIO = 0.8;

export interface AiBudgetStatus {
    /** Tokens consumed this UTC month. */
    used: number;
    /** Monthly cap (null = unlimited — self-hosted / ENTERPRISE). */
    limit: number | null;
    /** Tokens left before the hard stop (null when unlimited). */
    remaining: number | null;
    /** True when at/over 80% of the limit (advisory, non-blocking). */
    softWarn: boolean;
    /** Billing mode the status was evaluated under. */
    mode: BillingMode;
}

/**
 * Assert the tenant is within its monthly AI token budget. Throws a 403
 * `codedForbidden('AI_BUDGET_EXCEEDED', …)` on hard stop; otherwise returns
 * the status (so the caller can react to `softWarn`). Call BEFORE the model
 * call in `completeWithRouting`.
 */
/**
 * The single gate every AI spend path must pass — completions AND embeddings
 * (#1345).
 *
 * ## Why this exists beside `assertAiBudget` rather than replacing it
 *
 * `assertAiBudget` was called from exactly one file, `ai/routing.ts`. That is
 * a genuine choke point for COMPLETIONS, and not one for embeddings: three
 * paths reach a provider without going through routing at all —
 * `jobs/embed-chunks.ts`, `ai/rag/retrieve.ts` and `usecases/rag.ts`. So a
 * tenant at its hard stop could still drive embedding spend, and RAG
 * ingestion embeds per CHUNK.
 *
 * The unverified-farm allowance rides inside the same check, so it bounds what
 * a new signup can embed as well as what it can ask.
 *
 * ## Why not gate inside the provider
 *
 * `AiProvider.embed()` is the point every embedding path reaches and would be
 * the better choke point — but `getEmbeddingProvider()` is synchronous and
 * takes no context, and `embed(opts)` has no tenant in its options. Gating
 * there means either an interface change across every provider and call site,
 * or reading the tenant from AsyncLocalStorage, where a missing context would
 * have to fail open or closed and both are wrong for different callers (a seed
 * script has no tenant; a request that lost its context must not be exempt).
 *
 * So the gate stays at the call sites and
 * `tests/guards/ai-spend-gate-covers-embeddings.test.ts` DERIVES the
 * population from the filesystem instead: any file reaching an embedding
 * provider must call this, so bypass number four fails CI rather than being
 * discovered later. That is the trade — N call sites with a derived guard,
 * against one choke point with a context problem.
 */
export async function assertAiSpendAllowed(ctx: RequestContext): Promise<AiBudgetStatus> {
    // Deliberately a thin delegation today. It exists as its own name because
    // the two call-site populations are different — `routing.ts` for
    // completions, the embedding paths for the rest — and because a future
    // embedding-specific rule (a separate cap, a cheaper tier) belongs here
    // rather than inside the monthly-cap function.
    return assertAiBudget(ctx);
}

/**
 * What an UNVERIFIED farm may use in a UTC month when
 * `AI_UNVERIFIED_MONTHLY_TOKEN_CAP` is unset. The same as a verified farm's
 * (owner, 2026-12-26: «1,000,000 for everyone»), after 100,000 stopped the
 * owner's own farm at some sixty questions (OD72, 2026-12-23). The allowance
 * stays a lever: set lower, it binds again and says so.
 */
const DEFAULT_UNVERIFIED_AI_TOKEN_CAP = 1_000_000;

/** The `reason` param of `AI_BUDGET_EXCEEDED` when the smaller allowance is the one spent. */
export const UNVERIFIED_FARM_REASON = 'unverified_farm';

/** The platform farm is never held to the unverified allowance. */
async function isPlatformFarm(ctx: RequestContext): Promise<boolean> {
    if (ctx.tenantSlug) return isPlatformTenant(ctx.tenantSlug);
    // A job builds its context from a tenant id alone.
    const farm = await prisma.tenant.findUnique({
        where: { id: ctx.tenantId },
        select: { slug: true },
    });
    return isPlatformTenant(farm?.slug);
}

/**
 * The farm's own monthly limit: the plan's, or the smaller unverified-farm
 * allowance when that is what binds (OD72, replacing OD11's "no budget").
 *
 * Applied only where somebody can verify a farm: SaaS, or a deployment whose
 * platform farm is configured (`PLATFORM_TENANT_SLUG`), which is where the
 * review console lives. A self-hosted install without one keeps its full
 * allowance, because its farms could never leave the smaller one.
 *
 * It is a `min`, never a raise: a plan already below the allowance keeps its
 * own limit and its own refusal, since verifying would not give it more.
 */
async function farmLimit(
    ctx: RequestContext,
    mode: BillingMode,
    planLimit: number | null,
): Promise<{ limit: number | null; cappedAsUnverified: boolean }> {
    const full = { limit: planLimit, cappedAsUnverified: false };
    if (mode !== 'SAAS' && !isPlatformTenantConfigured()) return full;

    const cap = env.AI_UNVERIFIED_MONTHLY_TOKEN_CAP ?? DEFAULT_UNVERIFIED_AI_TOKEN_CAP;
    if (planLimit !== null && planLimit <= cap) return full;
    if (await isFarmVerified(ctx)) return full;
    if (await isPlatformFarm(ctx)) return full;
    return { limit: cap, cappedAsUnverified: true };
}

export async function assertAiBudget(ctx: RequestContext): Promise<AiBudgetStatus> {
    const mode = getBillingMode();
    const plan = await getEffectivePlan(ctx);
    const { limit, cappedAsUnverified } = await farmLimit(ctx, mode, getLimit(plan, 'ai_tokens'));

    // Unlimited (self-hosted / ENTERPRISE) — never block on the farm's own
    // usage, never query it. The deployment's shared ceiling still applies.
    if (limit === null) {
        await assertDeploymentAiBudget();
        return { used: 0, limit: null, remaining: null, softWarn: false, mode };
    }

    const used = await getAiTokensUsedThisMonth(ctx);

    if (used >= limit) {
        throw codedForbidden(
            'AI_BUDGET_EXCEEDED',
            `${plan} plan allows ${limit} AI tokens per month; ` +
                `tenant has used ${used} this month.`,
            {
                plan,
                limit: String(limit),
                used: String(used),
                // Selects the sentence that also says a verified farm gets
                // more. Same code, because the month IS spent and it renews.
                ...(cappedAsUnverified ? { reason: UNVERIFIED_FARM_REASON } : {}),
            },
        );
    }

    // Last, so a farm over its OWN limit is told that and not this.
    await assertDeploymentAiBudget();

    const remaining = Math.max(0, limit - used);
    const softWarn = used >= SOFT_WARN_RATIO * limit;
    return { used, limit, remaining, softWarn, mode };
}
