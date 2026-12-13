/**
 * The safety guard over a knowledge-base answer (#3505).
 *
 * `askKnowledgeBase` (`usecases/rag.ts`) answers a question from retrieved
 * sources. Behind the `ai.advisor-routing` flag, `/knowledge/ask` runs that
 * SAME retrieval and answer and then passes the result through this guard,
 * which adds what the knowledge base never had:
 *
 *   1. the question's advisory INTENT (`classifyAdvisoryIntent`, which reads
 *      Bulgarian since #3505);
 *   2. for a high-stakes intent (dosage / chemical-mixing / regulatory) with
 *      NO sources, the safe-fallback answer — "follow the label, ask a
 *      licensed agronomist or БАБХ" — in place of the bare "not in my
 *      sources", which tells a farmer asking about a dose nothing about where
 *      the authoritative answer is;
 *   3. the disclaimer, on EVERY result, in the question's language.
 *
 * ## What it deliberately does NOT do
 *
 * It does not change retrieval, the prompt, the model tier or the answer
 * text of a grounded reply. The owner's instruction was that the live route
 * keeps the knowledge base's answer and gains intent handling; the full
 * structured advisor (`askAgronomyAdvisor`, which refuses every dosage
 * question that names no product and re-asks the strongest tier) stays
 * unrouted, because this route carries no product reference and would refuse
 * every dosage question it receives. Escalating the tier is a separate
 * decision, recorded in `docs/implementation-notes/2026-12-13-advisor-routing.md`.
 *
 * Pure and synchronous: no model call, no database, no audit. The usecase
 * audits a refusal.
 *
 * ## Every result goes through `makeGuardedResult`
 *
 * Same invariant as `advisor.ts`'s `makeResult`, held by the same guard
 * (`tests/guards/advisory-disclaimer-coverage.test.ts`): no result-shaped
 * literal is returned directly, so no path can omit the disclaimer.
 */
import type { Locale } from '@/lib/i18n/locales';
import type { RetrievedChunk } from '@/app-layer/ai/rag/retrieve';
import { classifyAdvisoryIntent, isHighStakes, type AdvisoryIntent } from './classify-intent';
import { advisoryDisclaimer, advisoryLocale, safeFallbackAnswer } from './disclaimer';

/** The knowledge base's own answer — structurally `AskKnowledgeBaseResult`. */
export interface KnowledgeAnswer {
    answer: string;
    sources: RetrievedChunk[];
}

export interface GuardedKnowledgeAnswer extends KnowledgeAnswer {
    intent: AdvisoryIntent;
    /**
     * True when the guard REPLACED the knowledge base's answer with the safe
     * fallback (a high-stakes question with no sources). False whenever the
     * knowledge base's own answer is returned, including its "not in my
     * sources" answer to a general question.
     */
    refused: boolean;
    disclaimer: string;
    /** The language the disclaimer and any fallback are written in. */
    locale: Locale;
}

function makeGuardedResult(
    partial: Omit<GuardedKnowledgeAnswer, 'disclaimer' | 'locale'>,
    locale: Locale,
): GuardedKnowledgeAnswer {
    return { ...partial, locale, disclaimer: advisoryDisclaimer(locale) };
}

/** Apply intent handling and the disclaimer to a knowledge-base answer. */
export function guardKnowledgeAnswer(query: string, kb: KnowledgeAnswer): GuardedKnowledgeAnswer {
    const intent = classifyAdvisoryIntent(query);
    const locale = advisoryLocale(query);

    if (isHighStakes(intent) && kb.sources.length === 0) {
        return makeGuardedResult(
            { answer: safeFallbackAnswer(locale), sources: [], intent, refused: true },
            locale,
        );
    }

    return makeGuardedResult(
        { answer: kb.answer, sources: kb.sources, intent, refused: false },
        locale,
    );
}
