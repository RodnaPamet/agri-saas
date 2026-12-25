/**
 * Advisory disclaimer + safe-fallback copy (feat/ai-evals-safety; Bulgarian
 * since #3505).
 *
 * Exported so the advisor, the knowledge-ask guard, the UI and the tests all
 * share ONE source of truth. The disclaimer rides on EVERY advisory result;
 * the safe fallback is what a high-stakes (dosage / chemical-mixing /
 * regulatory) query gets when the answer cannot be safely grounded — a
 * calibrated "go to the label / a licensed agronomist / the regulator"
 * message, NEVER a guess.
 *
 * ## Why these are constants here and not catalogue keys
 *
 * They are safety copy with structural guards on them
 * (`tests/guards/advisory-disclaimer-coverage.test.ts` asserts each language
 * names an agronomist), and the eval runner compares answers against the
 * fallback verbatim. Their neighbour `NO_SOURCES_ANSWER`
 * (`ai/rag/build-context.ts`) is a constant for the same reason. Both
 * languages live side by side in one `Record<Locale, string>`, so a third
 * locale is a compile error until it has copy.
 *
 * ## Which language
 *
 * The QUESTION's, via `advisoryLocale`: a question written in Cyrillic is
 * answered in Bulgarian, one written in Latin script with no Cyrillic in
 * English, unless its words are Bulgarian typed in Latin letters («kakva e
 * dozata»). A question in neither script (digits, punctuation) gets Bulgarian —
 * the asker is a signed-in user whose `uiLanguage` column defaults to `bg`,
 * which is the `RECIPIENT_FALLBACK_LOCALE` reasoning, not the anonymous-page
 * `DEFAULT_LOCALE`.
 */
import type { Locale } from '@/lib/i18n/locales';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';
import { NO_SOURCES_ANSWER } from '@/app-layer/ai/rag/build-context';

const DISCLAIMERS: Readonly<Record<Locale, string>> = {
    en:
        'This is general guidance, not a prescription — verify with a licensed '
        + 'agronomist and the product label before acting.',
    bg:
        'Това е обща насока, а не предписание — преди да действате, проверете с '
        + 'правоспособен агроном и с етикета на продукта.',
};

/**
 * "Not in my sources", for an ordinary question. English is the exact sentence
 * the model is told to use (`NO_SOURCES_ANSWER`), which code matches; Bulgarian
 * is what a farmer who asked in Bulgarian reads instead of it.
 */
const NOT_IN_SOURCES: Readonly<Record<Locale, string>> = {
    en: NO_SOURCES_ANSWER,
    bg: 'Нямам това в източниците си.',
};

const SAFE_FALLBACKS: Readonly<Record<Locale, string>> = {
    en:
        "I can't safely answer this from the information I have. For dosage, "
        + 'tank-mixing, re-entry (REI), or pre-harvest (PHI) decisions, follow the '
        + 'product label exactly and consult a licensed agronomist or your local '
        + 'agricultural regulator before applying anything.',
    bg:
        'Не мога да отговоря безопасно на този въпрос с информацията, с която '
        + 'разполагам. За доза, смесване в резервоара, срок за повторно влизане или '
        + 'карантинен срок следвайте точно етикета на продукта и се консултирайте с '
        + 'правоспособен агроном или с БАБХ, преди да приложите каквото и да е.',
};

/** Stamped on every advisory response. Must mention "agronomist". */
export const ADVISORY_DISCLAIMER = DISCLAIMERS.en;

/** The Bulgarian disclaimer. Must mention «агроном». */
export const ADVISORY_DISCLAIMER_BG = DISCLAIMERS.bg;

/**
 * Returned when a high-stakes query cannot be grounded (no citations, or
 * no structured product data for a dosage/REI/PHI ask). It tells the user
 * exactly where to get the authoritative answer instead of guessing.
 */
export const SAFE_FALLBACK_ANSWER = SAFE_FALLBACKS.en;

/** The Bulgarian safe fallback. */
export const SAFE_FALLBACK_ANSWER_BG = SAFE_FALLBACKS.bg;

const CYRILLIC = /\p{Script=Cyrillic}/u;
const LATIN = /\p{Script=Latin}/u;

/** Bulgarian question words in Latin letters. None of them is an English word. */
const LATIN_BULGARIAN =
    /\b(?:kolko|kakva|kakav|kakyv|kakuv|kakvo|kakvi|koga|moga|moje|mozhe|dali|dozata|karantinen|zabranen|razreshen|trqbva|tryabva|sledva|protiv|sreshtu|sreshu)\b/i;

/**
 * The language to answer a question's safety copy in. Cyrillic anywhere →
 * `bg`; Latin and no Cyrillic → `en`, or `bg` when the words are Bulgarian;
 * neither → `RECIPIENT_FALLBACK_LOCALE`.
 */
export function advisoryLocale(query: string): Locale {
    if (CYRILLIC.test(query)) return 'bg';
    if (LATIN.test(query)) return LATIN_BULGARIAN.test(query) ? 'bg' : 'en';
    return RECIPIENT_FALLBACK_LOCALE;
}

/** The disclaimer in `locale`. */
export function advisoryDisclaimer(locale: Locale): string {
    return DISCLAIMERS[locale];
}

/** The safe-fallback answer in `locale`. */
export function safeFallbackAnswer(locale: Locale): string {
    return SAFE_FALLBACKS[locale];
}

/** "Not in my sources" in `locale`, for an ordinary question. */
export function notInSourcesAnswer(locale: Locale): string {
    return NOT_IN_SOURCES[locale];
}
