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
 * the sentence is about a solution. Rain is litres per square metre; that is
 * weather, not a dose, and is let through. Grams or millilitres per square
 * metre are a dose.
 *
 * Every pattern here runs in the web process on text a model wrote, so none may
 * have two ways to read one character: `tests/unit/ai/answer-support.test.ts`
 * times them all on long runs of separators.
 */

/** "No letter or digit before / after" — Unicode word boundaries (see classify-intent). */
export const B = '(?<![\\p{L}\\p{N}])';
export const E = '(?![\\p{L}\\p{N}])';

export const DIGITS = '(?:\\d+(?:[.,]\\d+)?|[½¼¾⅓])';
const NUMBER = `${DIGITS}(?:\\s?[-–]\\s?${DIGITS})?`;
/** Numbers in words, with the everyday short forms («двайсет», «единайсет»). */
export const NUMBER_WORDS: Readonly<Record<string, number>> = {
    един: 1, една: 1, едно: 1, два: 2, две: 2, три: 3, четири: 4, пет: 5, шест: 6, седем: 7, осем: 8, девет: 9,
    десет: 10, единадесет: 11, единайсет: 11, дванадесет: 12, дванайсет: 12, тринадесет: 13, тринайсет: 13,
    четиринадесет: 14, четиринайсет: 14, петнадесет: 15, петнайсет: 15, шестнадесет: 16, шестнайсет: 16,
    седемнадесет: 17, седемнайсет: 17, осемнадесет: 18, осемнайсет: 18, деветнадесет: 19, деветнайсет: 19,
    двадесет: 20, двайсет: 20, тридесет: 30, трийсет: 30, четиридесет: 40, четирийсет: 40, петдесет: 50,
    шестдесет: 60, шейсет: 60, седемдесет: 70, осемдесет: 80, деветдесет: 90,
    сто: 100, двеста: 200, триста: 300, четиристотин: 400, петстотин: 500, шестстотин: 600, седемстотин: 700,
    осемстотин: 800, деветстотин: 900, половин: 0.5,
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11,
    twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
    twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, half: 0.5,
};
/** Amounts in words: «два литра», «двеста грама», "two litres", «половин литър». */
const NUMBER_WORD = [
    ...Object.keys(NUMBER_WORDS), 'хиляда', 'хиляди', 'стотина', 'стотин', 'няколко', 'hundred', 'thousand', 'a', 'an',
].join('|');
/** Units a sprayer is measured by when there is no scale: spoons, drops, tablets. */
export const SPOONFUL = {
    tbsp: 'супен\\p{L}*\\s(?:лъжиц|лъжич)\\p{L}*|tablespoons?|tbsp',
    tsp: 'чаен\\p{L}*\\s(?:лъжиц|лъжич)\\p{L}*|teaspoons?|tsp',
    spoon: '(?:лъжиц|лъжич)\\p{L}*|spoon(?:ful)?s?',
    drop: 'капк(?:а|ата|и|ите)|drops?',
    tablet: 'таблетк(?:а|ата|и|ите)|tablets?',
    cup: 'чаш(?:а|ата|и|ите)|cups?',
    sachet: 'саше(?:та|тата|то)?|sachets?',
} as const;
/** «50 кубика» of a product are millilitres; «50 кубика вода» are cubic metres. */
export const CUBE = 'кубик\\p{L}*(?!\\s+вода)';
export const VOLUME_OR_MASS = [
    // Bulgarian.
    'мл', 'милилитр\\p{L}*', 'милилитър', 'л', 'литр\\p{L}*', 'литър', 'см3', 'см³', 'куб\\.?\\s?см',
    'г', 'гр', 'грам\\p{L}*', 'кг', 'килограм\\p{L}*', 'мг', 'капач\\p{L}*', CUBE,
    // English.
    'ml', 'millilit\\p{L}*', 'l', 'lit(?:er|re)s?', 'cm3', 'cm³', 'cc', 'g', 'grams?', 'kg', 'kilograms?',
    'mg', 'oz', 'fl\\.?\\s?oz', 'gal(?:lons?)?', 'pints?', 'quarts?', 'capfuls?', 'lbs?', 'pounds?',
    ...Object.values(SPOONFUL),
].join('|');
/** Units that are spelled out, so a number in words before them is an amount. */
const SPELLED_UNIT = 'милилитр\\p{L}*|милилитър|литр\\p{L}*|литър|грам\\p{L}*|килограм\\p{L}*|капач\\p{L}*|'
    + 'millilit\\p{L}*|lit(?:er|re)s?|grams?|kilograms?|capfuls?|gallons?|ounces?|pounds?|мл|кг|ml|kg|'
    + `${CUBE}|`
    + Object.values(SPOONFUL).join('|');
/** «Ар» is 100 m²; its English name is left out, because "are" is a verb. */
export const AREA = 'дка|декар\\p{L}*|ха|хектар\\p{L}*|ара?|da|ha|decares?|hectares?|acres?';

const AMOUNT_SOURCE = `${B}${NUMBER}\\s?(?:${VOLUME_OR_MASS})${E}`;
// Not "a drop in temperature".
const AMOUNT_IN_WORDS = new RegExp(`${B}(?!a drop${E})(?:${NUMBER_WORD})\\s(?:${SPELLED_UNIT})${E}`, 'iu');
/**
 * A rate per area, with or without a number: «г/ха», «литра на хектар», "per
 * decare". Checked on its own, before any exception for years or rain — «1900
 * г/ха» is a dose, not a year, and no rain is measured per decare.
 */
export const RATE = new RegExp(
    // An abbreviation may carry its dot («2000 г. на хектар», «мл. на дка»),
    // and the slash may be spaced («1900 г. / ха»).
    `${B}(?:${VOLUME_OR_MASS})\\.?(?:\\s*\\/\\s*|\\s+(?:на|per|a|an)\\s+)(?:${AREA})${E}`,
    'iu',
);
export const SQUARE_METRE = '[мm][²2]|кв\\.?\\s?м(?:етр\\p{L}*|етър)?|квадрат\\p{L}*\\sмет(?:ър|р\\p{L}*)|sq\\.?\\s?m|square\\smet(?:er|re)s?';
/** What follows an amount per ONE square metre: «/м²», « дъжд на кв. м», " per m2". */
const PER_SQUARE_METRE = new RegExp(
    `^\\.?\\s?(?:(?:дъжд|вода|rain)\\s)?(?:\\/\\s?|(?:на|per|a)\\s)(?:един\\s)?(?:${SQUARE_METRE})${E}`,
    'iu',
);
/** A spray liquid or liquid fertiliser: «0,3 л/м² разтвор» is not rain. */
const SPRAY_LIQUID = new RegExp(
    `${B}(?:разтвор\\p{L}*|работн\\p{L}* течност|течн\\p{L}* тор\\p{L}*|solution|spray mix|liquid fertili[sz]er)`,
    'iu',
);
const LITRES = /(?<!\p{L})(?:л|литр\p{L}*|литър|l|lit(?:er|re)s?)\.?$/iu;
/**
 * Rain: LITRES per square metre, the same quantity as millimetres. Never grams
 * or millilitres, which are how a garden's fertiliser is written («30 г/м²»).
 */
export function isRain(amount: string, rest: string, sentence: string): boolean {
    return LITRES.test(amount) && PER_SQUARE_METRE.test(rest) && !SPRAY_LIQUID.test(sentence);
}
/** «2026», and the «12.2026» a date ends with. */
const ONE_YEAR = '(?:\\d{1,2}\\.)?(?:19|20)\\d{2}';
/** «2026 г.», «22.12.2026 г.», «2025-2026 г.», «2024 и 2025 г.»: years, not grams. */
export const YEARS = new RegExp(`^(?:${ONE_YEAR}(?:\\s?[-–—]\\s?|\\s(?:до|и|или)\\s))?${ONE_YEAR}\\s?г\\.?$`, 'iu');

/** «%», «процента», "per cent" and «0,3 на сто», which is not «на сто литра» or «на сто декара». */
export const PER_CENT = `(?:%|процент\\p{L}*|per\\s?cent|на\\s+сто(?!\\s+(?:${VOLUME_OR_MASS}|${AREA}|растени|дърв|семе))${E})`;
/** «двупроцентов», «трипроцентен»: the number is inside the word. */
export const PERCENT_IN_WORD = '(полу|едно|дву|три|четири|пет|шест|седем|осем|десет)процент\\p{L}*';
const PERCENT_SOURCE = `${B}(${NUMBER})\\s?${PER_CENT}`;
/** A percentage counts as a solution's strength only within a few words of one. */
const SOLUTION_WORD = '(?:разтвор\\p{L}*|концентрац\\p{L}*|бордо\\p{L}*|solution\\p{L}*|concentrat\\p{L}*|bordeaux)';
/** «1% смес» is a strength; a feed or seed mix gives its percentages after the word. */
const MIXTURE_WORD = '(?:смес(?:та|и|ите)?|mix(?:ture)?s?)';
export const PERCENT_SOLUTION = new RegExp(
    `${PERCENT_SOURCE}(?:-?\\p{L}*)?(?:\\s+\\S+){0,2}?\\s+(?:${SOLUTION_WORD}|${MIXTURE_WORD})${E}`
        + `|${B}${SOLUTION_WORD}(?:\\s+\\S+){0,3}?\\s+${NUMBER}\\s?${PER_CENT}`
        + `(?:\\s+(?:до|или|и|to|or|and)\\s+${NUMBER}\\s?${PER_CENT})?`
        + `|${B}${PERCENT_IN_WORD}\\s+(?:\\p{L}+\\s+)?(?:${SOLUTION_WORD}|${MIXTURE_WORD})${E}`,
    'iu',
);

export const WAITING_PERIOD = new RegExp(
    [
        // «карантинен срок», «карантинния период» — not a quarantine DISEASE or
        // PEST, which is plant-health news a photo hint may well name.
        `${B}карантин\\p{L}*\\s(?:срок\\p{L}*|период\\p{L}*)`,
        `${B}карантин\\p{L}*(?:\\s\\S+){0,3}?\\s\\d+\\s?(?:дни|дена|ден|часа|час)${E}`,
        `${B}(?:срок|срокът|срока|период|периодът|периода) (?:на|за) изчакване`,
        `${B}(?:изчаквател|карент|предреколт|предприбир)\\p{L}*\\s(?:срок|период|интервал)\\p{L}*`,
        `${B}карента(?:та)?${E}`,
        `${B}waiting (?:period|interval)`,
        `${B}повторно (?:на)?влизане`,
        // «Срокът до жътва», «интервалът преди беритба»: the period, by what it runs to.
        `${B}(?:срок|интервал)\\p{L}*\\s(?:до|преди)\\s(?:жътв|прибир|беритб|коситб)`,
        `${B}(?:pre-?)?harvest interval`,
        `${B}(?:interval|period) (?:to|before) harvest`,
        // The heading of a label's column, not "20 days to harvest".
        `(?<!\\d\\s)${B}days (?:to|before) harvest`,
        `${B}withdrawal period`,
        `${B}re-?entry`,
        `${B}withholding period`,
        `${B}(?:phi|rei)${E}`,
    ].join('|'),
    'iu',
);

/** A name followed by a concentration and a formulation code: «Фалкон 460 ЕК», "Amistar 250 SC". */
const FORMULATION = '(?:ЕК|ЕС|СК|КС|ВГ|ВДГ|СЛ|ВП|ОД|МЕ|EC|SC|CS|WG|WDG|SL|WP|OD|ME|SE|EW|SG|DC|ZC)';
const PRODUCT_NAME = new RegExp(
    `${B}\\p{Lu}[\\p{L}-]{1,40}(?:\\s\\p{Lu}[\\p{L}-]{1,40})?\\s?®?\\s?\\d+(?:[.,]\\d+)?\\s?${FORMULATION}${E}|\\p{L}®`,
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
        if (YEARS.test(m[0])) continue;
        if (isRain(m[0], rest, text)) continue;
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

/** Words that say a figure is about the crop taken off the field. */
const YIELD_WORD = 'добив\\p{L}*|добит\\p{L}*|реколт\\p{L}*|прибран\\p{L}*|yield\\p{L}*|harvested';
/**
 * Words that say something is PUT ON the field, name what is, or say what a
 * yield would take. In a sentence with one of these no figure is read as a
 * yield: «За по-висок добив са нужни 20 кг/дка» is a dose.
 */
const APPLIED_WORD = new RegExp(
    `${B}(?:слож\\p{L}*|слаг\\p{L}*|внес\\p{L}*|внас\\p{L}*|добав\\p{L}*|разхвърл\\p{L}*|използвай\\p{L}*|дайте`
        + '|(?:на|раз)?пръс\\p{L}*|поръс\\p{L}*|нужн\\p{L}*|необходим\\p{L}*|по-(?:вис|доб|гол|мно)\\p{L}*|третир\\p{L}*|(?:на)?тор(?!т)\\p{L}*|подхран\\p{L}*|норм(?:а|ата|и|ите)|доз\\p{L}*'
        + '|(?:пести|херби|фунги|инсекти)цид\\p{L}*|препарат\\p{L}*|карбамид\\p{L}*|селитр\\p{L}*|азот\\p{L}*'
        + '|appl(?:y|ied|ication)|need\\p{L}*|requir\\p{L}*|higher|better|spray\\p{L}*|spread|broadcast|add|use|treat\\p{L}*|dos(?:e|es|age)|rates?'
        + `|(?:pest|herb|fung|insect)icides?|fertili[sz]\\p{L}*|urea|nitrogen)${E}`,
    'iu',
);
const YIELD_AMOUNT = `${NUMBER}\\s?(?:кг|килограм\\p{L}*|kg|kilograms?|т|тон\\p{L}*|t|tonnes?|tons?)`
    + `(?:\\.?(?:\\s*\\/\\s*|\\s+(?:на|от|per|a|an)\\s+)(?:${AREA}|${SQUARE_METRE}))?`;
/**
 * The figure must stand beside the yield word: a few words after it, or one
 * before. Words are split on spaces ALONE. Counting «:» and «,» both as part of
 * a word and as a gap between words made this exponential: «Добив » and forty
 * colons held the web process for forty seconds.
 */
const YIELD_FIGURE = new RegExp(
    `${B}(?:${YIELD_WORD})${E}[:,]?(?:\\s+[^\\s\\d]+){0,5}?(?:\\s+|[:–-]\\s?)${YIELD_AMOUNT}${E}`
        + `|${B}${YIELD_AMOUNT}\\s+(?:\\p{L}+\\s+)?(?:${YIELD_WORD})${E}`,
    'giu',
);

/** «12 000 кг» → «12000 кг», so a spaced thousand reads as one number. */
export function joinThousands(text: string): string {
    return text.replace(/(?<![\d.,])(\d{1,3})[ \u00a0\u202f](\d{3})(?![\d])/gu, '$1$2');
}

/**
 * The sentence with its yield figures taken out. A yield is written in the
 * same units as a dose («Добивът е 520 кг/дка»), so it is told apart by the
 * words around it: a yield word right beside it, and nothing in the sentence
 * that is applied to a field.
 */
export function withoutYieldFigures(sentence: string): string {
    return APPLIED_WORD.test(sentence) ? sentence : joinThousands(sentence).replace(YIELD_FIGURE, ' ');
}

/**
 * `statesPrescription`, with a yield let through. For a text that is GIVEN the
 * farm's yields and may repeat them: the dashboard briefing.
 */
export function statesDose(sentence: string): boolean {
    return statesPrescription(withoutYieldFigures(sentence));
}

/** Split into sentences without cutting «2000 г. на хектар» in two. */
export function splitSentences(text: string): string[] {
    // A new sentence starts with a capital, a digit or an opening quote. Not
    // splitting before a lower-case word keeps «2000 г. на хектар» and «мл. на
    // дка» in ONE sentence, where the rate can be seen; split, «на хектар.»
    // alone says nothing and «Нужни са 2000 г.» reads as a year.
    return text
        .split(/(?<=[.!?…])\s+(?=[\p{Lu}\p{N}«„"'(\[])/u)
        .filter((s) => s.trim().length > 0);
}

/** Split into sentences, drop the ones `test` refuses, count what went. */
export function withoutPrescriptions(
    text: string,
    test: (sentence: string) => boolean = isPrescriptive,
): { text: string; dropped: number } {
    const sentences = splitSentences(text);
    const kept = sentences.filter((s) => !test(s));
    return { text: kept.join(' ').trim(), dropped: sentences.length - kept.length };
}
