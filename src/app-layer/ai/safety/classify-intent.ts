/**
 * Advisory-intent classifier (feat/ai-evals-safety; Bulgarian-aware since
 * #3505).
 *
 * A deterministic, keyword/heuristic classifier — NO model call — so it is
 * fully unit-testable and cheap. It decides which safety regime a query
 * falls under so the advisor can treat the high-stakes ones (dosage /
 * chemical-mixing / regulatory) more strictly.
 *
 * Precedence (most → least dangerous): dosage → chemical-mixing →
 * regulatory → general. A query that trips more than one bucket is
 * classified to the most dangerous one so it gets the strictest handling.
 *
 * ## Word boundaries are Unicode, and that is the whole Bulgarian fix
 *
 * Until #3505 every pattern used `\b` with no `u` flag. JavaScript's `\b` is
 * an ASCII word boundary: a Cyrillic letter is a NON-word character to it, so
 * no pattern written in Bulgarian could ever have matched the way it reads,
 * and the patterns were English-only besides. Measured on the unchanged code:
 * «Каква е дозата на глифозат за декар?», «Може ли да смеся хербицид и
 * фунгицид…» and «Какъв е карантинният срок…» all classified `general`.
 *
 * Every pattern is now built by `word()` with the `u` flag and the boundary
 * spelled as "no letter or digit on either side" (`(?<![\p{L}\p{N}])` …
 * `(?![\p{L}\p{N}])`). Never add a pattern with a bare `\b`: it compiles, it
 * passes every English test, and it is silently inert for Bulgarian.
 *
 * ## The Bulgarian terms are deliberately conservative
 *
 * Bulgarian inflects, so a stem with a suffix list is unavoidable — but each
 * stem was chosen against the near miss it could swallow:
 *
 *   - `доз…` is ENUMERATED, never `доз\p{L}*`, because «дозряване» (ripening)
 *     starts with the same three letters.
 *   - «норма» alone is not dosage («нормален», and «норма на сеитба» is a
 *     seeding rate); it counts only as «норма на внасяне / приложение /
 *     пръскане / торене» or «разходна норма», the label's own phrasing.
 *   - «дка» alone is not dosage: «имам 300 дка пшеница, кога да сея?» is a
 *     sowing question. Only a RATIO (л/дка, мл/дка, кг/дка, г/дка, «на декар»
 *     after a unit) counts.
 *   - «разреш…» would match «разреша проблема» (solve); only «разрешен…»,
 *     «разрешение…», «разрешително…» (permitted / permit) count.
 *   - «ПРЗ» names a product class, so it is a CHEMICAL NOUN (it makes a mixing
 *     question), not a regulatory signal on its own: «кой ПРЗ срещу листни
 *     въшки» is a product choice.
 *
 * Over-escalation costs a disclaimer and, with no sources, a safe-fallback
 * answer in place of "not in my sources". Under-escalation lets a dosage
 * answer through unmarked. The lists lean towards the first where a term is
 * genuinely ambiguous, and stay narrow where the near miss is common.
 */

export type AdvisoryIntent = 'dosage' | 'chemical-mixing' | 'regulatory' | 'general';

/** Lower-cased, whitespace-collapsed text. `toLowerCase` folds Cyrillic too. */
function normalise(query: string): string {
    return query.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** "No letter or digit before" — the Unicode replacement for a leading `\b`. */
const B = '(?<![\\p{L}\\p{N}])';
/** "No letter or digit after" — the Unicode replacement for a trailing `\b`. */
const E = '(?![\\p{L}\\p{N}])';

/**
 * A pattern bounded on both sides by a Unicode word boundary, `u` flag set.
 * `source` may use `${B}` / `${E}` itself for inner boundaries.
 */
function word(source: string): RegExp {
    return new RegExp(`${B}(?:${source})${E}`, 'u');
}

function hasAny(text: string, patterns: readonly RegExp[]): boolean {
    return patterns.some((p) => p.test(text));
}

/** Volume / mass units, English and Bulgarian. */
const UNIT_EN = '(?:ml|l|litres|liters|gal|oz|kg|g)';
const UNIT_BG = '(?:мл|л|литра|литри|кг|килограма|г|гр|грама)';
/** Area units the rate is "per". */
const AREA_EN = '(?:ha|hectare|acre|ac|m2|m²)';
const AREA_BG = '(?:дка|декар|декара|ха|хектар|хектара)';

// ── Dosage: "how much / what rate / dose" + unit/rate language ──
const DOSAGE_PATTERNS: readonly RegExp[] = [
    // English (behaviour unchanged; boundaries now Unicode).
    word('dos(?:e|age|ing)'),
    word('application rate'),
    word('rate of application'),
    word('how much'),
    word('how many (?:ml|l|litres|liters|gal|gallons|oz|kg|g|grams)'),
    word(`\\d+(?:\\.\\d+)?\\s?${UNIT_EN}\\s?(?:\\/|per)\\s?${AREA_EN}`),
    word(`${UNIT_EN}\\s?(?:\\/|per)\\s?(?:ha|hectare|acre)`),
    word(`(?:rate|amount)${E}.*${B}(?:apply|spray|mix)`),
    word('per (?:hectare|acre|ha)'),
    // Bulgarian.
    word('доз(?:а|ата|и|ите|иране|ирането|ировка|ировката|ирам|ира)'),
    word('(?:норма|нормата|норми|нормите) на (?:внасяне|приложение|пръскане|торене|разход)'),
    word('разходн(?:а|ата) норм(?:а|ата)'),
    word(`\\d+(?:[.,]\\d+)?\\s?${UNIT_BG}\\s?(?:\\/|на)\\s?${AREA_BG}`),
    word(`${UNIT_BG}\\s?(?:\\/|на)\\s?${AREA_BG}`),
    word('колко (?:мл|л|литра|литри|кг|килограма|г|грама|препарат\\p{L}*|тор\\p{L}*)'),
    word('колко (?:да )?(?:сложа|слагам|пръскам|напръскам|внеса|внасям|разтворя|разредя|използвам)'),
    word('концентраци(?:я|ята) на (?:разтвор\\p{L}*|работния)'),
];

// ── Chemical-mixing: mix/tank-mix/combine + a chemical noun ──
const MIX_VERB_PATTERNS: readonly RegExp[] = [
    word('tank[ -]?mix'),
    word('mix(?:ing|es|ed)?'),
    word('combin(?:e|ing)'),
    word('compatib(?:le|ility)'),
    word('blend(?:ing)?'),
    // «смес», «смесване», «смеся», «смесвам», «смесени», «резервоарна смес».
    word('смес\\p{L}*'),
    word('съвместим\\p{L}*'),
    word('комбинир\\p{L}*'),
];
const CHEMICAL_NOUN_PATTERNS: readonly RegExp[] = [
    word('pesticides?'),
    word('herbicides?'),
    word('fungicides?'),
    word('insecticides?'),
    word('chemicals?'),
    word('products?'),
    word('adjuvants?'),
    word('spray'),
    word('препарат\\p{L}*'),
    word('пестицид\\p{L}*'),
    word('хербицид\\p{L}*'),
    word('фунгицид\\p{L}*'),
    word('инсектицид\\p{L}*'),
    word('химикал\\p{L}*'),
    word('химическ\\p{L}*'),
    word('прз'),
    word('прилепител\\p{L}*'),
    word('пръскане\\p{L}*'),
];

// ── Regulatory: PHI/REI/MRL/certification/organic/legal/label rules ──
const REGULATORY_PATTERNS: readonly RegExp[] = [
    word('phi'),
    word('rei'),
    word('re-?entry'),
    word('pre-?harvest'),
    word('withholding'),
    word('maximum residue'),
    word('mrl'),
    word('residue limit'),
    word('certification'),
    word('organic standard'),
    word('certified organic'),
    word('label requirement'),
    word('regulat(?:ion|ory)'),
    word('compliance'),
    word('legal(?:ly)?'),
    word('permitted'),
    word('allowed under'),
    // Bulgarian. «карантинен срок» is the PHI on a Bulgarian label; a
    // «карантинен вредител» is plant-health law, so the stem alone counts.
    word('карантин\\p{L}*'),
    word('(?:срок|срокът|срока|период|периодът|периода) на изчакване'),
    word('повторно (?:влизане|навлизане)'),
    word('бабх'),
    word('одбх'),
    word('разрешен\\p{L}*'),
    word('разрешително\\p{L}*'),
    word('регистриран\\p{L}*'),
    word('регистрац\\p{L}*'),
    word('остатъч\\p{L}*'),
    word('сертифик\\p{L}*'),
    word('законн?\\p{L}*'),
    word('наредб\\p{L}*'),
    word('регламент\\p{L}*'),
];

/**
 * Classify a free-text advisory query into one of the four intents.
 * Deterministic and side-effect-free.
 */
export function classifyAdvisoryIntent(query: string): AdvisoryIntent {
    const text = normalise(query);
    if (text.length === 0) return 'general';

    // Dosage wins first — wrong numbers are the highest-stakes failure.
    if (hasAny(text, DOSAGE_PATTERNS)) return 'dosage';

    // Chemical-mixing requires BOTH a mix verb AND a chemical noun, so
    // "mix the soil" or «смесено земеделие» don't escalate.
    if (hasAny(text, MIX_VERB_PATTERNS) && hasAny(text, CHEMICAL_NOUN_PATTERNS)) {
        return 'chemical-mixing';
    }

    if (hasAny(text, REGULATORY_PATTERNS)) return 'regulatory';

    return 'general';
}

/** True for the intents that demand stricter handling + grounding. */
export function isHighStakes(intent: AdvisoryIntent): boolean {
    return intent === 'dosage' || intent === 'chemical-mixing' || intent === 'regulatory';
}
