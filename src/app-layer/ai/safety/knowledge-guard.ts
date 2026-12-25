/**
 * The safety guard over a knowledge-base answer (#3505; hardened 2026-12-24).
 *
 * `askKnowledgeBase` (`usecases/rag.ts`) answers a question from retrieved
 * sources. `/knowledge/ask` runs that and then passes the result through this
 * guard, always, which adds:
 *
 *   1. the question's advisory INTENT (`classifyAdvisoryIntent`);
 *   2. for a high-stakes intent (dosage / chemical-mixing / regulatory), the
 *      safe fallback — "follow the label, ask a licensed agronomist or БАБХ" —
 *      whenever the answer is not safely grounded. That is: no sources, the
 *      model said its sources do not hold the answer, the answer cites none
 *      of them, or it states an amount or a waiting period that is in no
 *      passage it cites (`answer-support.ts`);
 *   3. the last two checks for ANY answer that states a dose or a waiting
 *      period, whatever was asked;
 *   4. the disclaimer, on EVERY result, in the question's language.
 *
 * ## Why "no sources" is not enough of a test
 *
 * With vectors on, retrieval has no similarity floor: it returns the nearest
 * passages for any question, so `sources` is never empty. The shared corpus
 * holds no dose by design, so the ordinary dose question ends in the model's
 * own "not in my sources". Until 2026-12-24 that sentence reached the farmer
 * above a list of unrelated citations, and the fallback could not fire.
 *
 * ## What it deliberately does NOT do
 *
 * It does not change retrieval, the prompt or the model tier, and it never
 * rewrites an answer: a reply is shown as the model wrote it or replaced
 * whole. The full structured advisor (`askAgronomyAdvisor`, which refuses
 * every dosage question that names no product and re-asks the strongest tier)
 * stays unrouted, because this route carries no product reference.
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
import { isNoSourcesAnswer, sayTrailingRefusalAs } from '@/app-layer/ai/rag/build-context';
import { checkAnswer, type SupportFailure } from './answer-support';
import { classifyAdvisoryIntent, isHighStakes, type AdvisoryIntent } from './classify-intent';
import { advisoryDisclaimer, advisoryLocale, notInSourcesAnswer, safeFallbackAnswer } from './disclaimer';

/** The knowledge base's own answer — structurally `AskKnowledgeBaseResult`. */
export interface KnowledgeAnswer {
    answer: string;
    sources: RetrievedChunk[];
    /** Set when passages were found and the model found no answer in them. */
    notInSources?: true;
}

/** Why the safe fallback was shown instead of an answer. */
export type RefusalReason = 'no-sources' | 'not-in-sources' | SupportFailure;

export interface GuardedKnowledgeAnswer {
    answer: string;
    sources: RetrievedChunk[];
    /**
     * The question's intent. When a GENERAL question's answer is refused for a
     * dose or a waiting period of its own, this is `dosage` or `regulatory`:
     * a client shows the fallback by the intent, and must here too.
     */
    intent: AdvisoryIntent;
    /**
     * True when the guard REPLACED the knowledge base's answer with the safe
     * fallback. False whenever the knowledge base's own answer is returned,
     * including its "not in my sources" answer to a general question.
     */
    refused: boolean;
    /** Set exactly when `refused`. */
    refusalReason?: RefusalReason;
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

/** Apply intent handling, the support check and the disclaimer to a knowledge-base answer. */
export function guardKnowledgeAnswer(query: string, kb: KnowledgeAnswer): GuardedKnowledgeAnswer {
    const intent = classifyAdvisoryIntent(query);
    const locale = advisoryLocale(query);
    const highStakes = isHighStakes(intent);
    const refuse = (refusalReason: RefusalReason, as: AdvisoryIntent = intent) =>
        makeGuardedResult(
            { answer: safeFallbackAnswer(locale), sources: [], intent: as, refused: true, refusalReason },
            locale,
        );

    const declined = kb.notInSources === true || (kb.sources.length > 0 && isNoSourcesAnswer(kb.answer));
    if (declined || kb.sources.length === 0) {
        if (highStakes) return refuse(declined ? 'not-in-sources' : 'no-sources');
        // Passages the model rejected are not sources of anything. The model says it
        // in English whatever was asked, because code matches that sentence.
        const answer = isNoSourcesAnswer(kb.answer) ? notInSourcesAnswer(locale) : kb.answer;
        return makeGuardedResult({ answer, sources: [], intent, refused: false }, locale);
    }

    const { stated, failure } = checkAnswer(kb.answer, kb.sources, query);
    if (failure && (highStakes || stated.doses > 0 || stated.waitingPeriods > 0)) {
        return refuse(failure, highStakes ? intent : stated.doses > 0 ? 'dosage' : 'regulatory');
    }

    const answer = locale === 'en' ? kb.answer : sayTrailingRefusalAs(kb.answer, notInSourcesAnswer(locale));
    return makeGuardedResult({ answer, sources: kb.sources, intent, refused: false }, locale);
}
