import { classifyAdvisoryIntent } from './classify-intent';

/**
 * What an AI hint or explanation must never show a farmer: an amount of a
 * product, a waiting period, or a product's name.
 *
 * ## Why amounts are matched by UNIT, not by vocabulary
 *
 * `classifyAdvisoryIntent` decides how to treat a QUESTION, and its patterns
 * are about asking («колко», «доза», «л/дка»). As a filter on an ANSWER it
 * missed amounts written any other way — «200 мл на 100 л вода», «0,3%
 * разтвор», «80 см3/дка», "200 ml per decare", all measured passing on #3787 —
 * and dropped sentences that carried no amount at all, such as «Дозата няма да
 * стигне до листата» and «вятър, комбиниран с дъжд, прави пръскането
 * безсмислено».
 *
 * The weather an explanation talks about needs мм, л/м², km/h, °C and %
 * humidity, and none of those is a volume or a mass. So a number beside a
 * volume or mass unit is an amount of product, and a percentage is one when
 * the sentence is about a solution. Rain per square metre is weather, not a
 * dose, and is let through.
 */

/** "No letter or digit before / after" — Unicode word boundaries (see classify-intent). */
const B = '(?<![\\p{L}\\p{N}])';
const E = '(?![\\p{L}\\p{N}])';

const NUMBER = '\\d+(?:[.,]\\d+)?(?:\\s?[-–]\\s?\\d+(?:[.,]\\d+)?)?';
const VOLUME_OR_MASS = [
    // Bulgarian.
    'мл', 'милилитр\\p{L}*', 'л', 'литр\\p{L}*', 'литър', 'см3', 'см³', 'куб\\.?\\s?см',
    'г', 'гр', 'грам\\p{L}*', 'кг', 'килограм\\p{L}*', 'мг',
    // English.
    'ml', 'millilit\\p{L}*', 'l', 'lit(?:er|re)s?', 'cm3', 'cm³', 'cc', 'g', 'grams?', 'kg', 'kilograms?',
    'mg', 'oz', 'fl\\.?\\s?oz', 'gal(?:lons?)?', 'pints?', 'quarts?',
].join('|');
const AMOUNT_SOURCE = `${B}${NUMBER}\\s?(?:${VOLUME_OR_MASS})${E}`;
/** Rain: litres per square metre is the same quantity as millimetres. */
const PER_SQUARE_METRE = /^\s?(?:\/\s?(?:м|m)[²2]|на\s+(?:квадратен\s+метър|кв\.?\s?м)|per\s+(?:square\s+met(?:er|re)|m[²2]))/iu;
/** «2026 г.» is a year. */
const YEAR = /(?:19|20)\d{2}\s?г$/u;

const PERCENT = new RegExp(`${B}${NUMBER}\\s?(?:%|процент\\p{L}*|per\\s?cent)`, 'iu');
const SOLUTION = /разтвор|концентрац|препарат|работн\p{L}* течност|solution|concentrat|product|tank/iu;

const WAITING_PERIOD = new RegExp(
    [
        `${B}карантин\\p{L}*`,
        `${B}(?:срок|срокът|срока|период|периодът|периода) на изчакване`,
        `${B}повторно (?:на)?влизане`,
        `${B}pre-?harvest interval`,
        `${B}re-?entry`,
        `${B}withholding period`,
        `${B}(?:phi|rei)${E}`,
    ].join('|'),
    'iu',
);

/** A name followed by a concentration and a formulation code: «Фалкон 460 ЕК», "Amistar 250 SC". */
const FORMULATION = '(?:ЕК|ЕС|СК|КС|ВГ|ВДГ|СЛ|ВП|ОД|МЕ|EC|SC|CS|WG|WDG|SL|WP|OD|ME|SE|EW|SG|DC|ZC)';
const PRODUCT_NAME = new RegExp(
    `${B}\\p{Lu}[\\p{L}-]+(?:\\s\\p{Lu}[\\p{L}-]+)?\\s?®?\\s?\\d+(?:[.,]\\d+)?\\s?${FORMULATION}${E}|\\p{L}®`,
    'u',
);

/** Mixing PRODUCTS — not "wind combined with rain", which is weather. */
const MIX_VERB = new RegExp(`${B}(?:смес\\p{L}*|tank[ -]?mix\\p{L}*|mix(?:ing|ed|es)?|combin\\p{L}*|комбинир\\p{L}*)${E}`, 'iu');
const PRODUCT_NOUN = new RegExp(
    `${B}(?:препарат\\p{L}*|пестицид\\p{L}*|хербицид\\p{L}*|фунгицид\\p{L}*|инсектицид\\p{L}*|прилепител\\p{L}*|прз|`
        + `pesticides?|herbicides?|fungicides?|insecticides?|adjuvants?)${E}`,
    'iu',
);

function statesAmount(text: string): boolean {
    const re = new RegExp(AMOUNT_SOURCE, 'giu');
    for (let m = re.exec(text); m; m = re.exec(text)) {
        if (YEAR.test(m[0])) continue;
        if (PER_SQUARE_METRE.test(text.slice(m.index + m[0].length))) continue;
        return true;
    }
    return PERCENT.test(text) && SOLUTION.test(text);
}

/**
 * Does this sentence prescribe? An amount of product, a percentage solution, a
 * waiting period, a product's name, or a mix of products. Used on its own by
 * «Обясни», where a sentence about the weather must survive.
 */
export function statesPrescription(text: string): boolean {
    return (
        statesAmount(text)
        || WAITING_PERIOD.test(text)
        || PRODUCT_NAME.test(text)
        || (MIX_VERB.test(text) && PRODUCT_NOUN.test(text))
    );
}

/**
 * The photo hint's test: everything `statesPrescription` refuses, AND
 * `classifyAdvisoryIntent`'s two prescription intents. The hint keeps the
 * broader vocabulary it shipped with, so it is never less strict than it was.
 */
export function isPrescriptive(text: string): boolean {
    const intent = classifyAdvisoryIntent(text);
    return intent === 'dosage' || intent === 'chemical-mixing' || statesPrescription(text);
}

/** Split into sentences, drop the ones `test` refuses, count what went. */
export function withoutPrescriptions(
    text: string,
    test: (sentence: string) => boolean = isPrescriptive,
): { text: string; dropped: number } {
    const sentences = text.split(/(?<=[.!?…])\s+/).filter((s) => s.trim().length > 0);
    const kept = sentences.filter((s) => !test(s));
    return { text: kept.join(' ').trim(), dropped: sentences.length - kept.length };
}
