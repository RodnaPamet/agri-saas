/**
 * Agronomy advisor usecase — the safety-guarded knowledge answer (#3505).
 *
 * `askAdvisor` is what `POST /api/t/{tenantSlug}/knowledge/ask` calls, for
 * every question. It sat behind `ai.advisor-routing` until 2026-12-24, when
 * the owner made the safety layer permanent: a switch that turns off a
 * disclaimer and a pure check made the advice less safe instead of off.
 *
 * It runs EXACTLY the knowledge base's retrieval and answer — it calls
 * `askKnowledgeBase` itself rather than a copy of it, so the two cannot drift
 * — and then applies the safety guard (`ai/safety/knowledge-guard.ts`): the
 * question's intent, the check that a dose is in a cited passage, the safe
 * fallback, and the disclaimer in the question's language.
 *
 * ## The spend gates still apply, by construction
 *
 * Nothing here calls a model or an embedding. `askKnowledgeBase` does, and it
 * reaches `retrieve` (which carries its own embedding-spend gate) and
 * `completeWithRouting` (which calls `assertAiBudget` unconditionally). The
 * guard is pure: refusing an answer costs nothing beyond the call that made it.
 *
 * ## Why this no longer delegates to `askAgronomyAdvisor`
 *
 * It did, and had no production caller (#3505 finding 1). That advisor does
 * its own retrieval with its own prompt and refuses every dosage question
 * that names no product; this route carries no product reference, so routing
 * it there would have refused every dosage question asked and changed every
 * other answer's prompt. The owner's instruction was to keep the knowledge
 * base's answer and add intent handling. `askAgronomyAdvisor` stays, exercised
 * offline by the eval runner, until a product-aware surface needs it.
 *
 * The `classify-photo` job called `askKnowledgeBase` directly, because its
 * question was machine-composed from a classifier label rather than a
 * farmer's; that job is retired (P10.8 follow-up).
 */
import { auditAdvisoryEvent, AI_ADVISORY_REFUSED } from '@/app-layer/ai/safety/advisor';
import {
    guardKnowledgeAnswer,
    type GuardedKnowledgeAnswer,
    type RefusalReason,
} from '@/app-layer/ai/safety/knowledge-guard';
import { askKnowledgeBase, type AskKnowledgeBaseOptions, type AskKnowledgeBaseResult } from './rag';
import { logger } from '@/lib/observability/logger';
import type { RequestContext } from '../types';

export type { GuardedKnowledgeAnswer, AskKnowledgeBaseOptions };

/** The guarded answer, and how its sources were searched for. */
export type AdvisedAnswer = GuardedKnowledgeAnswer & Pick<AskKnowledgeBaseResult, 'searchMode'>;

/** Injectable seams — production passes nothing. */
export interface AskAdvisorDeps {
    askKnowledgeBase: typeof askKnowledgeBase;
    audit: typeof auditAdvisoryEvent;
}

const DEFAULT_DEPS: AskAdvisorDeps = {
    askKnowledgeBase,
    audit: auditAdvisoryEvent,
};

/** What the audit row says. It names the reason, never the question or the answer. */
const REFUSAL_DETAIL: Readonly<Record<RefusalReason, string>> = {
    'no-sources': 'no sources for high-stakes query',
    'not-in-sources': 'the retrieved sources do not answer a high-stakes query',
    uncited: 'the answer cited none of its sources',
    'unsupported-figure': 'the answer stated an amount or waiting period that no cited source holds',
};

export async function askAdvisor(
    ctx: RequestContext,
    query: string,
    opts: AskKnowledgeBaseOptions = {},
    deps: AskAdvisorDeps = DEFAULT_DEPS,
): Promise<AdvisedAnswer> {
    const started = Date.now();
    const kb = await deps.askKnowledgeBase(ctx, query, opts);
    const guarded = guardKnowledgeAnswer(query, kb);
    if (guarded.refusalReason) {
        // The audit sink is best-effort and never throws (see its docblock).
        await deps.audit(ctx, AI_ADVISORY_REFUSED, guarded.intent, REFUSAL_DETAIL[guarded.refusalReason]);
    }
    // One line per answer (A5.2): what was searched, how many passages came
    // back, what became of them and how long it took. Never the question, the
    // answer or a source's text.
    logger.info('advisor answer', {
        component: 'advisor',
        tenantId: ctx.tenantId,
        searchMode: kb.searchMode ?? 'unknown',
        sources: kb.sources.length,
        outcome: guarded.refused ? 'refused' : guarded.sources.length > 0 ? 'answered' : 'no_answer',
        ...(guarded.refusalReason ? { refusalReason: guarded.refusalReason } : {}),
        intent: guarded.intent,
        durationMs: Date.now() - started,
    });
    return { ...guarded, ...(kb.searchMode ? { searchMode: kb.searchMode } : {}) };
}
