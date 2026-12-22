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

const DIGITS = '(?:\\d+(?:[.,]\\d+)?|[½¼¾⅓])';
const NUMBER = `${DIGITS}(?:\\s?[-–]\\s?${DIGITS})?`;
/** Amounts in words: «два литра», «двеста грама», "two litres", «половин литър». */
const NUMBER_WORD = [
    'един', 'една', 'едно', 'два', 'две', 'три', 'четири', 'пет', 'шест', 'седем', 'осем', 'девет', 'десет',
    'двадесет', 'тридесет', 'петдесет', 'сто', 'двеста', 'триста', 'четиристотин', 'петстотин', 'хиляда',
    'половин', 'няколко',
    'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'twenty', 'fifty',
    'hundred', 'thousand', 'half', 'a', 'an',
].join('|');
const VOLUME_OR_MASS = [
    // Bulgarian.
    'мл', 'милилитр\\p{L}*', 'милилитър', 'л', 'литр\\p{L}*', 'литър', 'см3', 'см³', 'куб\\.?\\s?см',
    'г', 'гр', 'грам\\p{L}*', 'кг', 'килограм\\p{L}*', 'мг', 'капач\\p{L}*',
    // English.
    'ml', 'millilit\\p{L}*', 'l', 'lit(?:er|re)s?', 'cm3', 'cm³', 'cc', 'g', 'grams?', 'kg', 'kilograms?',
    'mg', 'oz', 'fl\\.?\\s?oz', 'gal(?:lons?)?', 'pints?', 'quarts?', 'capfuls?',
].join('|');
/** Units that are spelled out, so a number in words before them is an amount. */
const SPELLED_UNIT = 'милилитр\\p{L}*|милилитър|литр\\p{L}*|литър|грам\\p{L}*|килограм\\p{L}*|капач\\p{L}*|'
    + 'millilit\\p{L}*|lit(?:er|re)s?|grams?|kilograms?|capfuls?|gallons?|ounces?';
const AREA = 'дка|декар\\p{L}*|ха|хектар\\p{L}*|da|ha|decares?|hectares?|acres?';

const AMOUNT_SOURCE = `${B}${NUMBER}\\s?(?:${VOLUME_OR_MASS})${E}`;
const AMOUNT_IN_WORDS = new RegExp(`${B}(?:${NUMBER_WORD})\\s(?:${SPELLED_UNIT})${E}`, 'iu');
/**
 * A rate per area, with or without a number: «г/ха», «литра на хектар», "per
 * decare". Checked on its own, before any exception for years or rain — «1900
 * г/ха» is a dose, not a year, and no rain is measured per decare.
 */
const RATE = new RegExp(
    // An abbreviation may carry its dot («2000 г. на хектар», «мл. на дка»),
    // and the slash may be spaced («1900 г. / ха»).
    `${B}(?:${VOLUME_OR_MASS})\\.?(?:\\s*\\/\\s*|\\s+(?:на|per|a|an)\\s+)(?:${AREA})${E}`,
    'iu',
);
/** Rain: litres per square metre is the same quantity as millimetres. */
const PER_SQUARE_METRE =
    /^\s?(?:дъжд\s+|вода\s+|rain\s+)?(?:\/\s?(?:м|m)[²2]|\/\s?кв\.?\s?м|на\s+(?:м[²2]|квадратен\s+метър|кв\.?\s?м)|per\s+(?:square\s+met(?:er|re)|m[²2]))/iu;
/** A spray liquid: «0,3 л/м² разтвор» is not rain. */
const SPRAY_LIQUID = new RegExp(`${B}(?:разтвор\\p{L}*|работн\\p{L}* течност|solution|spray mix)`, 'iu');
/** «2026 г.» is a year. */
const YEAR = /(?:19|20)\d{2}\s?г$/u;

const PERCENT_SOURCE = `${B}(${NUMBER})\\s?(?:%|процент\\p{L}*|per\\s?cent)`;
/** A percentage counts as a solution's strength only within a few words of one. */
const SOLUTION_WORD = '(?:разтвор\\p{L}*|концентрац\\p{L}*|solution\\p{L}*|concentrat\\p{L}*)';
const PERCENT_SOLUTION = new RegExp(
    `${PERCENT_SOURCE}(?:-?\\p{L}*)?(?:\\s+\\S+){0,2}?\\s+${SOLUTION_WORD}${E}`
        + `|${B}${SOLUTION_WORD}(?:\\s+\\S+){0,3}?\\s+${NUMBER}\\s?(?:%|процент\\p{L}*|per\\s?cent)`,
    'iu',
);

const WAITING_PERIOD = new RegExp(
    [
        // «карантинен срок», «карантинния период» — not a quarantine DISEASE or
        // PEST, which is plant-health news a photo hint may well name.
        `${B}карантин\\p{L}*\\s(?:срок\\p{L}*|период\\p{L}*)`,
        `${B}карантин\\p{L}*(?:\\s\\S+){0,3}?\\s\\d+\\s?(?:дни|дена|ден|часа|час)${E}`,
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

/**
 * Mixing PRODUCTS. Two different kinds of product in one sentence («Добавете
 * прилепител към фунгицида», «комбинация от фунгицид и инсектицид»), or a
 * mixing verb that only ever means a tank mix. «Вятър, комбиниран с дъжд,
 * отнася препарата» names one product and is weather.
 */
const PRODUCT_KINDS: readonly RegExp[] = [
    'препарат\\p{L}*|products?',
    'пестицид\\p{L}*|pesticides?',
    'хербицид\\p{L}*|herbicides?',
    'фунгицид\\p{L}*|fungicides?',
    'инсектицид\\p{L}*|insecticides?',
    'прилепител\\p{L}*|adjuvants?|surfactants?',
    'тор(?:ове|а|ът)?|торов\\p{L}*|fertili[sz]ers?',
    'прз',
].map((k) => new RegExp(`${B}(?:${k})${E}`, 'iu'));
const TANK_MIX = new RegExp(`${B}(?:смес\\p{L}*|tank[ -]?mix\\p{L}*)${E}`, 'iu');

function mixesProducts(text: string): boolean {
    const kinds = PRODUCT_KINDS.filter((k) => k.test(text)).length;
    return kinds >= 2 || (kinds >= 1 && TANK_MIX.test(text));
}

/** The facts a caller sent, which an answer may repeat. */
export interface PrescriptionFacts {
    /** Every percentage the model was given (humidity), as numbers. */
    percents: number[];
}

function statesAmount(text: string, facts?: PrescriptionFacts): boolean {
    if (RATE.test(text) || AMOUNT_IN_WORDS.test(text)) return true;
    const re = new RegExp(AMOUNT_SOURCE, 'giu');
    for (let m = re.exec(text); m; m = re.exec(text)) {
        const rest = text.slice(m.index + m[0].length);
        if (YEAR.test(m[0])) continue;
        if (PER_SQUARE_METRE.test(rest) && !SPRAY_LIQUID.test(text)) continue;
        return true;
    }
    if (facts) {
        // With the facts in hand, a percentage is allowed only if it is one
        // that was sent: anything else is the model's own figure.
        const allowed = new Set(facts.percents.map((p) => Math.round(p)));
        const pct = new RegExp(PERCENT_SOURCE, 'giu');
        for (let m = pct.exec(text); m; m = pct.exec(text)) {
            const value = Number(m[1].replace(',', '.'));
            if (!Number.isFinite(value) || !allowed.has(Math.round(value))) return true;
        }
        return false;
    }
    return PERCENT_SOLUTION.test(text);
}

/**
 * Does this sentence prescribe? An amount of product or a rate per area, a
 * percentage solution, a waiting period, a product's name, or a mix of
 * products. Used on its own by «Обясни», where a sentence about the weather
 * must survive; `facts` lets it check percentages against what was sent.
 */
export function statesPrescription(text: string, facts?: PrescriptionFacts): boolean {
    return (
        statesAmount(text, facts)
        || WAITING_PERIOD.test(text)
        || PRODUCT_NAME.test(text)
        || mixesProducts(text)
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
    // A new sentence starts with a capital, a digit or an opening quote. Not
    // splitting before a lower-case word keeps «2000 г. на хектар» and «мл. на
    // дка» in ONE sentence, where the rate can be seen; split, «на хектар.»
    // alone says nothing and «Нужни са 2000 г.» reads as a year.
    const sentences = text
        .split(/(?<=[.!?…])\s+(?=[\p{Lu}\p{N}«„"'(\[])/u)
        .filter((s) => s.trim().length > 0);
    const kept = sentences.filter((s) => !test(s));
    return { text: kept.join(' ').trim(), dropped: sentences.length - kept.length };
}
