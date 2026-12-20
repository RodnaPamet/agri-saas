/**
 * Agronomy advisor usecase — the safety-guarded knowledge answer (#3505).
 *
 * `askAdvisor` is what `POST /api/t/{tenantSlug}/knowledge/ask` calls while
 * the `ai.advisor-routing` flag is ON. It runs EXACTLY the knowledge base's
 * retrieval and answer — it calls `askKnowledgeBase` itself rather than a
 * copy of it, so the two cannot drift — and then applies the safety guard
 * (`ai/safety/knowledge-guard.ts`): the question's intent, the safe fallback
 * for a high-stakes question with no sources, and the disclaimer in the
 * question's language.
 *
 * ## The spend gates still apply, by construction
 *
 * Nothing here calls a model or an embedding. `askKnowledgeBase` does, and it
 * reaches `retrieve` (which carries its own embedding-spend gate) and
 * `completeWithRouting` (which calls `assertAiBudget` unconditionally). The
 * guard's own refusal path spends nothing: it runs only when retrieval found
 * no sources, which is the branch where `askKnowledgeBase` already returned
 * without calling the model.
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
} from '@/app-layer/ai/safety/knowledge-guard';
import { askKnowledgeBase, type AskKnowledgeBaseOptions } from './rag';
import type { RequestContext } from '../types';

export type { GuardedKnowledgeAnswer, AskKnowledgeBaseOptions };

/** Injectable seams — production passes nothing. */
export interface AskAdvisorDeps {
    askKnowledgeBase: typeof askKnowledgeBase;
    audit: typeof auditAdvisoryEvent;
}

const DEFAULT_DEPS: AskAdvisorDeps = {
    askKnowledgeBase,
    audit: auditAdvisoryEvent,
};

export async function askAdvisor(
    ctx: RequestContext,
    query: string,
    opts: AskKnowledgeBaseOptions = {},
    deps: AskAdvisorDeps = DEFAULT_DEPS,
): Promise<GuardedKnowledgeAnswer> {
    const kb = await deps.askKnowledgeBase(ctx, query, opts);
    const guarded = guardKnowledgeAnswer(query, kb);
    if (guarded.refused) {
        // The audit sink is best-effort and never throws (see its docblock).
        await deps.audit(ctx, AI_ADVISORY_REFUSED, guarded.intent, 'no sources for high-stakes query');
    }
    return guarded;
}
