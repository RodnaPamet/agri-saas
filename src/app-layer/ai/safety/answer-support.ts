/**
 * Is every amount and waiting period in an answer written in a passage the
 * answer cites? (Owner decision 2026-12-24: dose answers are checked against
 * the cited passages.)
 *
 * The model is told to answer only from its sources, and nothing checked that
 * it did: an invented «900 мл/дка» was shown above a list of real sources and
 * read as sourced. This is the check, in code, with no second model call.
 *
 * ## What is compared
 *
 *   - amounts: a number (or a range, or a number in words) beside a volume or
 *     mass unit, or a spoon, drop, tablet, cup or sachet, with what it is per —
 *     an area, or a volume of water;
 *   - a solution's strength in per cent;
 *   - lengths of time, the form a waiting or re-entry period takes.
 *
 * Everything else — growth stages, temperatures, moisture, dates, row
 * spacing — is left alone, so an ordinary cited answer is not refused for a
 * number that is not a dose.
 *
 * ## Equal amounts, not equal strings
 *
 * «0,3 л/дка», «300 мл/дка» and "3 l/ha" are one rate, and so are «30 г/м²» and
 * «30 кг/дка», so units and areas are converted before comparing. What an amount
 * is PER must agree: 3 л/ха in the passage does not support 3 л/дка in the
 * answer, which is ten times more. The count belongs to it, in digits or in
 * words and on either side of the amount: «На десет декара са нужни 300 мл» is
 * 30 мл/дка. A tank, a plant or a tonne of seed is something to be per as well.
 *
 * A figure this module cannot read is supported only by the same words in a
 * passage; it is never assumed fine. That includes a unit with a word it does
 * not know in front of it, in a sentence about a rate or a waiting period.
 *
 * A length of time also says what it is FOR: «повторете след 7 дни» in the
 * passage does not support «карантинният срок е 7 дни» in the answer. When the
 * answer does not say, it is for what the QUESTION asked: «7 дни.» to «Какъв е
 * карантинният срок?» is a waiting period.
 *
 * Limits. A dose in a unit that is not listed below («две кофи») is not seen, nor
 * a strength in a wording that is not («на едно ведро вода»). A total («общо 600
 * мл») is read only when the question or the sentence says for how many decares;
 * otherwise it is refused. A waiting period said with none of the words below is
 * read as one only when the question asks for one. And it does NOT check that the
 * passage's figure is for the same product or crop.
 * Pure: no model, no database.
 */
import { AFTER_A_NAME } from './classify-intent';
import {
    AREA,
    B,
    CUBE,
    DIGITS,
    E,
    NUMBER_WORDS,
    PERCENT_IN_WORD,
    PERCENT_SOLUTION,
    PER_CENT,
    RATE,
    SPOONFUL,
    SQUARE_METRE,
    VOLUME_OR_MASS,
    WAITING_PERIOD,
    YEARS,
    isRain,
    joinThousands,
    splitSentences,
    withoutYieldFigures,
} from './prescriptions';

type Kind =
    | 'volume' | 'mass' | 'time' | 'percent' | 'ratio'
    | 'ppm' | 'pack' | 'cap' | 'oz' | 'gal' | 'pint' | 'quart'
    | keyof typeof SPOONFUL;

/**
 * What a length of time is for. `waiting`: a waiting period, harvest or entry not
 * said. `interval`: «интервал 10-14 дни», with nothing said about between what.
 */
type Subject = 'harvest' | 'entry' | 'waiting' | 'repeat' | 'interval' | null;

interface Figure {
    kind: Kind;
    /** In ml, g, hours or per cent; `null` when the number could not be read. */
    amount: number | null;
    /** What the amount is per: `decare`, `acre`, `water`, `mass`, a thing. `null`: the text does not say. */
    basis: string | null;
    /** `amount` per ONE decare, acre, litre of water, kilogram or thing. */
    rate: number | null;
    /** The passage counts what it is per: «300 мл на 10 декара». */
    counted?: boolean;
    subject?: Subject;
    /** «седмица след», «на 5-ия ден»: looked at in an answer only as a waiting period. */
    loose?: boolean;
    /** As written, lower-cased: the only support an unread number can have. */
    raw: string;
}

/** Unit pattern, its kind, and its size in the kind's base unit (ml, g, hours). */
const UNITS: ReadonlyArray<readonly [string, Kind, number]> = [
    ['мл|милилитр\\p{L}*|милилитър|см3|см³|куб\\.?\\s?см|ml|millilit\\p{L}*|cm3|cm³|cc', 'volume', 1],
    [CUBE, 'volume', 1],
    ['л|литр\\p{L}*|литър|l|lit(?:er|re)s?', 'volume', 1000],
    ['мг|mg', 'mass', 0.001],
    ['г|гр|грам\\p{L}*|g|grams?', 'mass', 1],
    ['кг|килограм\\p{L}*|kg|kilograms?', 'mass', 1000],
    ['lbs?|pounds?', 'mass', 453.59237],
    ['капач\\p{L}*|capfuls?', 'cap', 1],
    ['fl\\.?\\s?oz|oz|ounces?', 'oz', 1],
    ['gal(?:lons?)?', 'gal', 1],
    ['ppm', 'ppm', 1],
    ['pints?', 'pint', 1],
    ['quarts?', 'quart', 1],
    ...(Object.keys(SPOONFUL) as Array<keyof typeof SPOONFUL>).map((kind) => [SPOONFUL[kind], kind, 1] as const),
];
/** Tonnes are a dose only per area (manure, lime); a bare «3 тона» is a load. */
const TONNE = 'т|тон\\p{L}*|t|tonnes?|tons?';
/** So are packets: «2 опаковки на декар», not «купете 2 опаковки». */
const PACK = 'опаковк\\p{L}*|пакет\\p{L}*|флакон\\p{L}*|бутилк\\p{L}*|packs?|packets?|bottles?';
/** «14 календарни дни», "7 full days". */
const DAY_KIND = '(?:(?:календарн|работн|пълн|цел|calendar|working|full|clear)\\p{L}*\\s)?';
const TIMES: ReadonlyArray<readonly [string, Kind, number]> = [
    [`${DAY_KIND}(?:час(?:а|ов\\p{L}*)?|hours?)|ч|hrs?|h`, 'time', 1],
    [`${DAY_KIND}(?:дни|дена|ден|days?)|дневен|дневн\\p{L}*`, 'time', 24],
    ['седмиц\\p{L}*|weeks?', 'time', 24 * 7],
    ['месец\\p{L}*|months?', 'time', 24 * 30],
];

const FRACTIONS: Readonly<Record<string, number>> = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3 };
/** Number words that only mean something with a neighbour, or say no number. */
const UNREAD_WORDS = 'няколко|стотина|хиляда|хиляди|стотин|хил|hundred|thousand|several|few|dozen';
const WORD = `(?:${Object.keys(NUMBER_WORDS).join('|')}|${UNREAD_WORDS})`;

/** «200», «200-300», «от 200 до 300», «200 или 300», "between 2 and 3". */
const RANGE = `(${DIGITS})(?:(?:\\s?[-–—]\\s?|\\s+(?:до|и|или|to|and|or)\\s+)(${DIGITS}))?`;
/** One or more number words, with or without digits before them: «2 хиляди», "two hundred". */
const WORDS = `((?:(?:${DIGITS}|${WORD})\\s+(?:(?:и|and)\\s+)?){0,3}${WORD})`;

/** «две до три», "two or three": the lower end of a range in words. */
const LOW_WORD = `(?:(${WORD})(?:\\s?[-–—]\\s?|\\s(?:до|или|to|or)\\s))?`;

function figurePattern(unit: string): RegExp {
    return new RegExp(`${B}(?:${LOW_WORD}${WORDS}|${RANGE})\\s?-?\\s?(?:${unit})\\.?${E}`, 'giu');
}
/** A unit and the word right before it, for `unreadFigures`. */
const unitAfterWord = (unit: string) => new RegExp(`${B}(\\p{L}+)[\\s-](?:${unit})${E}`, 'giu');
const patterns = ([unit, kind, size]: readonly [string, Kind, number]) =>
    ({ re: figurePattern(unit), word: unitAfterWord(unit), kind, size });
const UNIT_PATTERNS = UNITS.map(patterns);
const TIME_PATTERNS = TIMES.map(patterns);
const TONNE_PATTERN = figurePattern(TONNE);
const PACK_PATTERN = figurePattern(PACK);

/**
 * How many of what an amount is per: «10», «десет», «десетте», «сто и петдесет».
 * A range or a count this cannot read gives no rate at all (`readCount`).
 */
const NUM = `(?:${DIGITS}(?:-?т[еа])?|${WORD}(?:т[еа])?${E})`;
const COUNT = `(${NUM}(?:(?:\\s?[-–—]\\s?|\\s+(?:(?:до|и|или|to|or|and)\\s+)?)${NUM}){0,4})`;
const PREPOSITION = 'на|за|в|във|към|per|a|an|in|to|for|each|every';
/** Between the preposition and the count: «на площ от 10 дка», «на всеки 10 дка», «за моите 10 дка». */
const FILLER = `(?:(?:площ\\p{L}*(?:\\s+от)?|блок\\p{L}*\\s+от|вс[ея]к\\p{L}*|всички(?:те)?|(?:мо|наш|ваш|тво)ите|тези|an\\s+area\\s+of|the|each|every|all|my|our|your|these)\\s+)?`;
/** One word between the count and the area: «10 обработваеми декара». Never a unit. */
const ADJECTIVE = `(?:((?!(?:${PREPOSITION}|от|до|по|с|и|или|of|and|or|${VOLUME_OR_MASS})${E})\\p{L}+)\\s+)?`;
const LITRE = 'литр\\p{L}*|литър|л|lit(?:er|re)s?|l';
const WATER_WORD = '(?:вода\\p{L}*|разтвор\\p{L}*|работен\\s+разтвор|water|solution)';
const KILOGRAM = 'килограм\\p{L}*|кг|kilograms?|kg';
const SEED = '(?:семе\\p{L}*|посевен\\p{L}*|зърно\\p{L}*|seeds?|grain)';
/**
 * What a dose is per when it is not per area, water or seed, by the stems of its
 * names. The two languages share a name, because a Bulgarian answer may cite an
 * English passage.
 */
const THINGS: Readonly<Record<string, string>> = {
    tank: 'резервоар|пръскачк|цистерн|tank|sprayer|knapsack',
    barrel: 'варел|barrel',
    can: 'бидон|туб',
    bucket: 'кофа|кофи|bucket',
    plant: 'растени|стрък|plant',
    tree: 'дърв|tree',
    bush: 'храст|bush',
    root: 'корен|root',
    hole: 'гнезд|дупк|hole',
    pot: 'саксии|саксия|pot',
    bed: 'лех',
    row: 'row',
    hive: 'кошер|hive',
    animal: 'глав|животн|крав|head|animal|cow',
};
const VESSELS = new Set(['tank', 'barrel', 'can', 'bucket']);
const thingOf = (stem: string) => Object.keys(THINGS).find((k) => new RegExp(`^(?:${THINGS[k]})$`, 'iu').test(stem))!;
const THING = `(${Object.values(THINGS).join('|')})\\p{L}*`;

/** «/дка», « на », « глифозат на всеки »: what joins an amount to what it is per. */
const LINK = new RegExp(
    `^(?:\\s+(?!(?:${PREPOSITION})${E})[\\p{L}-]+){0,3}?(?:\\s*(\\/)\\s*|\\s+(${PREPOSITION})\\s+)${FILLER}`,
    'iu',
);
const AREA_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?${ADJECTIVE}(${AREA}|${SQUARE_METRE})${E}`, 'iu');
const WATER_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?(?:${LITRE})${E}`, 'iu');
const MASS_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?(?:(${KILOGRAM})|${TONNE})${E}`, 'iu');
const THING_AT = new RegExp(`^(?:${COUNT}[\\s-]?)?(?:${THING}|(\\p{L}{2,}))`, 'iu');
/**
 * «На листата», «на пшеницата», «на почвата», «на ръка»: where or how, not how
 * much per what. The amount stays one with no basis.
 */
const WHERE = new RegExp(
    '^(?:лист|почв|посев|култур|нив|пол|блок|пшени|ечеми|цареви|слънчог|рапи|домат|ръка|сухо|вечер|сутрин|ден|дни|седмиц|месец|сезон|час|година'
        + '|leaves|leaf|soil|crop|field|wheat|barley|maize|day|week|month|season|hour|year)',
    'iu',
);

/** The same four anywhere in a sentence, for «На 10 декара са нужни 300 мл». */
const LEAD = `(?:${B}(${PREPOSITION})\\s+${FILLER})`;
const ANY_AREA = new RegExp(`${LEAD}?${B}(?:${COUNT}[\\s-]?)?${ADJECTIVE}(${AREA})${E}`, 'giu');
/** A square metre must be what something is per: «Площта е 500 м²» is a size. */
const ANY_METRE = new RegExp(`${LEAD}(?:${COUNT}[\\s-]?)?${ADJECTIVE}(${SQUARE_METRE})${E}`, 'giu');
const ANY_WATER = new RegExp(
    `${LEAD}(?:${COUNT}[\\s-]?(?:${LITRE})${E}(\\s+${WATER_WORD})?|(?:${LITRE})\\s+${WATER_WORD})`,
    'giu',
);
const ANY_SEED = new RegExp(`${LEAD}(?:${COUNT}[\\s-]?)?(?:(${KILOGRAM})|${TONNE})\\s+(?:\\p{L}+\\s+)?${SEED}`, 'giu');
const ANY_THING = new RegExp(`${LEAD}(?:${COUNT}[\\s-]?)?${THING}`, 'giu');

function readNumber(text: string): number {
    return FRACTIONS[text] ?? Number(text.replace(',', '.'));
}

/**
 * «Двайсет и един» → 21, «сто и петдесет» → 150, "twenty-one" → 21. Hundreds,
 * then tens, then units, each smaller than what it is added to; anything else
 * («две хиляди») is not read.
 */
function readWords(text: string): number | null {
    let total = 0;
    let room = Infinity;
    for (const w of text.toLowerCase().split(/[\s-]+/)) {
        if (w === 'и' || w === 'and') continue;
        const n = NUMBER_WORDS[w] ?? NUMBER_WORDS[w.replace(/т[еа]$/, '')];
        if (n === undefined || n >= room) return null;
        total += n;
        room = n >= 100 ? 100 : n >= 20 ? 10 : Math.min(n, 1);
    }
    return total;
}

function readCount(text: string | undefined): number | null {
    if (text === undefined) return 1;
    const digits = text.replace(/-?т[еа]$/iu, '');
    const n = ONLY_DIGITS.test(digits) ? readNumber(digits) : readWords(text);
    return n === 0 ? null : n;
}
const ONLY_DIGITS = new RegExp(`^${DIGITS}$`, 'u');

/** What an amount is per, and where the text says so. `size: null`: how many could not be read. */
interface Per {
    basis: string;
    size: number | null;
    counted: boolean;
    start: number;
    end: number;
    /** Said with a preposition: «на 10 дка», not «имам 10 дка». */
    linked: boolean;
    /** «В 30 л вода»: what it is mixed into, which an area named beside it outranks. */
    dissolved?: boolean;
}

/** A hectare is ten decares, an are a tenth and a decare 1000 m², so all are read per decare. */
function areaOf(word: string): { basis: 'decare' | 'acre'; decares: number } {
    const w = word.toLowerCase();
    if (/^acre/.test(w)) return { basis: 'acre', decares: 1 };
    if (/^(?:[mм][²2]|кв|sq)/.test(w)) return { basis: 'decare', decares: 0.001 };
    if (/^ар/.test(w)) return { basis: 'decare', decares: 0.1 };
    return { basis: 'decare', decares: /^(?:ха|хек|ha|hect)/.test(w) ? 10 : 1 };
}

/**
 * How many areas. With no count, «на декар» and «всеки декар» are one, but
 * «моите декари» and «десетината декара» are a number nobody can read.
 */
function howMany(count: string | undefined, adjective: string | undefined, word: string, linked: boolean): number | null {
    if (count !== undefined) return readCount(count);
    if (/^(?:декари|хектари|decares|hectares|acres)/iu.test(word)) return null;
    if (adjective === undefined) return linked ? 1 : null;
    return /^(?:вс[ея]к|цял|each|every|whole)/iu.test(adjective) || /^(?:декар(?:ът)?|хектар(?:ът)?|decare|hectare|acre|кв.*)$/iu.test(word)
        ? 1
        : null;
}

const JOINED = new RegExp(`(?:\\/\\s*|${B}(?:${VOLUME_OR_MASS})\\.?\\s+)$`, 'iu');

/** Every area, water, seed and thing a sentence names that an amount may be per. */
function persIn(sentence: string): Per[] {
    const out: Per[] = [];
    const add = (m: RegExpMatchArray, basis: string, size: number | null, count: string | undefined, linked: boolean) =>
        out.push({ basis, size, counted: count !== undefined && size !== 1, start: m.index!, end: m.index! + m[0].length, linked });
    const area = (m: RegExpMatchArray) => {
        const [, preposition, count, adjective, word] = m;
        const linked = preposition !== undefined || JOINED.test(sentence.slice(Math.max(0, m.index! - 24), m.index));
        const a = areaOf(word);
        const n = howMany(count, adjective, word, linked);
        add(m, a.basis, n === null ? null : n * a.decares, n === 1 ? undefined : count, linked);
    };
    for (const m of sentence.matchAll(ANY_AREA)) area(m);
    if (out.length === 0) for (const m of sentence.matchAll(ANY_METRE)) area(m);
    for (const m of sentence.matchAll(ANY_WATER)) {
        // «За 3 л препарат» is not water; «на 10 л» is, said or not.
        if (m[3] === undefined && m[2] !== undefined && /^(?:за|for)$/iu.test(m[1])) continue;
        add(m, 'water', readCount(m[2]), m[2], true);
    }
    for (const m of sentence.matchAll(ANY_SEED)) add(m, 'mass', kilograms(m[2], m[3]), m[2], true);
    for (const m of sentence.matchAll(ANY_THING)) {
        const thing = thingOf(m[3]);
        if (!perThing(m[1], m[2], thing)) continue;
        add(m, thing, readCount(m[2]), m[2], true);
    }
    return out;
}

function kilograms(count: string | undefined, kilogram: string | undefined): number | null {
    const n = readCount(count);
    return n === null ? null : kilogram ? n : n * 1000;
}

/** «За дървета» says what for; «за 10 дървета», «на дърво» and «в резервоара» say per what. */
function perThing(link: string, count: string | undefined, thing: string): boolean {
    return count !== undefined || VESSELS.has(thing) || !/^(?:за|for|в|във|in|to|към)$/iu.test(link);
}

/** What the text right after an amount says it is per; `null` when it does not. */
function directPer(rest: string, from: number): Per | null {
    const link = LINK.exec(rest);
    if (!link) return null;
    const tail = rest.slice(link[0].length);
    const at = (m: RegExpExecArray, basis: string, size: number | null, count: string | undefined): Per => ({
        basis, size, counted: count !== undefined && size !== 1, start: from, end: from + link[0].length + m[0].length, linked: true,
    });
    const area = AREA_AT.exec(tail);
    if (area) {
        const a = areaOf(area[3]);
        const n = howMany(area[1], area[2], area[3], true);
        return at(area, a.basis, n === null ? null : n * a.decares, n === 1 ? undefined : area[1]);
    }
    const water = WATER_AT.exec(tail);
    if (water) return { ...at(water, 'water', readCount(water[1]), water[1]), dissolved: /^(?:в|във|in)$/iu.test(link[2] ?? '') };
    const mass = MASS_AT.exec(tail);
    if (mass) return at(mass, 'mass', kilograms(mass[1], mass[2]), mass[1]);
    const thing = THING_AT.exec(tail);
    if (!thing) return null;
    const [, count, known, other] = thing;
    if (known) {
        const name = thingOf(known);
        return perThing(link[1] ?? link[2], count, name) ? at(thing, name, readCount(count), count) : null;
    }
    // A word nobody listed, right after «на», «per» or a slash, is still
    // something the amount is per. After «за» or «в» it is what for, or where.
    if (WHERE.test(other) || !/^(?:\/|на|per|each|every)$/iu.test(link[1] ?? link[2])) return null;
    return at(thing, other.toLowerCase().slice(0, 5), readCount(count), count);
}

/**
 * Which of several an amount is per: the one they all agree on, else the last
 * one before it («На 1 дка 300 мл, на 10 дка 3 л»), else nobody can tell.
 */
function choose(pers: readonly Per[], start: number): Per | null {
    if (pers.length === 0) return null;
    if (new Set(pers.map((p) => `${p.basis}:${p.size}`)).size === 1) return pers[0];
    const before = pers.filter((p) => p.end <= start).sort((a, b) => b.end - a.end)[0];
    return before ?? { ...pers[0], size: null };
}
const isArea = (p: Per) => p.basis === 'decare' || p.basis === 'acre';

/** What a question says about area, for an amount in the answer that says nothing. */
interface Asked {
    /** The one area it asks about: «Колко Фалкон на декар?». */
    per: Per | null;
    /** The one area the farmer has, however it is said: «Имам 10 декара». */
    farm: Per | null;
}
function askedArea(question: string): Asked {
    const areas = persIn(normalise(question)).filter(isArea);
    const one = (list: Per[]) => (new Set(list.map((p) => `${p.basis}:${p.size}`)).size === 1 ? list[0] : null);
    return { per: one(areas.filter((p) => p.linked)), farm: one(areas.filter((p) => p.counted || p.size !== 1)) };
}
/** «Общо са нужни 600 мл», «за цялата площ»: for all the farmer has, not per one decare. */
const TOTAL = '(?:общо(?!\\s+взето)|цялат[ао]\\s+(?:площ|нива|поле)|целия\\s+блок|in\\s+total|total|altogether|whole\\s+(?:area|field|farm))';
const TOTAL_BEFORE = new RegExp(`${B}${TOTAL}${E}[^.;]*$`, 'iu');
const TOTAL_AFTER = new RegExp(`^\\s*(?:за\\s+|for\\s+the\\s+)?${TOTAL}${E}`, 'iu');

interface Match {
    amounts: Array<number | null>;
    raw: string;
    rest: string;
    start: number;
}

function matches(sentence: string, re: RegExp): Match[] {
    const out: Match[] = [];
    for (const m of sentence.matchAll(re)) {
        const [raw, low, words, first, second] = m;
        const rest = sentence.slice(m.index + raw.length);
        if (words) {
            // "twenty-one days" is one number, «два-три дни» is two.
            const joined = low && raw.startsWith(`${low}-${words}`) ? readWords(`${low}-${words}`) : null;
            out.push({ amounts: joined !== null ? [joined] : [low, words].filter(Boolean).map(readWords), raw, rest, start: m.index });
        }
        else out.push({ amounts: [first, second].filter(Boolean).map(readNumber), raw, rest, start: m.index });
    }
    return out;
}

/**
 * Words that stand before a unit without saying how many: «в л/ха», «колко
 * дни», «всеки ден», «в топли дни». Any OTHER word there may be a number this
 * module does not know, so it is not assumed fine.
 */
const NOT_A_NUMBER = new RegExp(
    '^(?:в|във|на|от|до|за|по|с|със|и|или|а|след|преди|колко|брой|броя|броят|повече|самия|същ\\p{L}*|всеки|всички|този|тези|онези'
        + '|следващи\\p{L}*|последни\\p{L}*|първи\\p{L}*|посочени\\p{L}*|указани\\p{L}*'
        + '|топли|горещи|студени|сухи|слънчеви|дъждовни|влажни|следобедни\\p{L}*|ранни\\p{L}*|светли\\p{L}*|вечерни\\p{L}*'
        + '|in|of|per|to|the|and|or|by|for|on|until|after|before|many|more|same|each|every|all|these|those|next|last|first|number'
        + '|warm|hot|cold|dry|sunny|rainy|early|late)$',
    'iu',
);

/** «<unknown word> дни»: a figure that can be supported only by the same words. */
function unreadFigures(sentence: string, units: ReadonlyArray<{ word: RegExp; re: RegExp; kind: Kind }>): Figure[] {
    let left = sentence;
    for (const { re } of units) left = left.replace(re, ' · ');
    const out: Figure[] = [];
    for (const { word, kind } of units) {
        for (const m of left.matchAll(word)) {
            if (NOT_A_NUMBER.test(m[1])) continue;
            out.push({ kind, amount: null, basis: null, rate: null, raw: m[0].toLowerCase() });
        }
    }
    return out;
}

/** «Внесете 2000 г» in a sentence about an area: grams, though it reads as a year. */
const APPLIED_BEFORE = new RegExp(`${B}(?:внес|внас|слож|слаг|използва|нужни са|необходими са)\\p{L}*\\s+$`, 'iu');

/**
 * The doses a sentence states: amounts, strengths and dilutions. `before` is the
 * area named earlier, for an amount in a sentence that names nothing itself, and
 * `farm` the one a total is for. With `farm` undefined a total is not looked for.
 */
function doseFigures(sentence: string, before: Per | null = null, farm?: Per | null): Figure[] {
    const pers = persIn(sentence);
    const found: Array<{ m: Match; kind: Kind; size: number; end: number; direct: Per | null }> = [];
    const add = (m: Match, kind: Kind, size: number, needsArea: boolean) => {
        if (isRain(m.raw, m.rest, sentence)) return;
        const end = m.start + m.raw.length;
        const direct = directPer(m.rest, end);
        const overArea = (direct && isArea(direct)) || pers.some((p) => p.linked && isArea(p) && (p.end <= m.start || p.start >= end));
        if (needsArea && !overArea) return;
        if (YEARS.test(m.raw) && !(direct && isArea(direct)) && !(overArea && APPLIED_BEFORE.test(sentence.slice(0, m.start)))) return;
        found.push({ m, kind, size, end, direct });
    };
    for (const { re, kind, size } of UNIT_PATTERNS) for (const m of matches(sentence, re)) add(m, kind, size, false);
    for (const m of matches(sentence, TONNE_PATTERN)) add(m, 'mass', 1_000_000, true);
    for (const m of matches(sentence, PACK_PATTERN)) add(m, 'pack', 1, true);

    // «300 мл/дка, а за 10 дка 3 л»: the first area belongs to the first amount.
    const taken = found.flatMap((f) => (f.direct ? [f.direct] : []));
    const overlaps = (p: Per, start: number, end: number) => p.start < end && p.end > start;
    const free = pers.filter((p) => !taken.some((t) => overlaps(p, t.start, t.end)));
    const chosen = found.map(({ m, end, direct }) => {
        // «На декар са нужни 300 мл в 30 л вода» is per decare, dissolved in water.
        const over = direct?.dissolved
            ? pers.filter((p) => p.linked && isArea(p) && (free.includes(p) || (p.start >= direct.end && p.start - direct.end < 8)))
            : [];
        if (direct) return choose(over, m.start) ?? direct;
        const others = (list: Per[]) => list.filter((p) => !overlaps(p, m.start, end));
        const pick = (list: Per[]) => choose(others(list).filter(isArea), m.start) ?? choose(others(list), m.start);
        const own = pick(free);
        if (own || farm === undefined) return own ?? pick(pers) ?? before;
        // From the amount before it: «60 мл на декар, общо 600 мл».
        const from = Math.max(0, ...found.filter((f) => f.end <= m.start).map((f) => f.end));
        if (!TOTAL_BEFORE.test(sentence.slice(from, m.start)) && !TOTAL_AFTER.test(m.rest)) return pick(pers) ?? before;
        return farm ?? { basis: 'decare', size: null, counted: true, start: from, end, linked: true };
    });

    const out: Figure[] = [];
    found.forEach(({ m, kind, size, end, direct }, i) => {
        // The water or seed another amount is per is not an amount of its own.
        if (!direct && chosen.some((p, j) => j !== i && p && p !== before && !isArea(p) && overlaps(p, m.start, end))) return;
        const per = chosen[i];
        const said = per && per !== before && per !== farm ? sentence.slice(Math.min(per.start, m.start), Math.max(per.end, end)) : m.raw;
        for (const n of m.amounts) {
            const amount = n === null ? null : n * size;
            out.push({
                kind,
                amount,
                basis: per && per.basis,
                rate: amount === null || !per?.size ? null : amount / per.size,
                counted: per?.counted,
                raw: said.toLowerCase(),
            });
        }
    });

    // A rate whose number this could not read is a dose all the same.
    if (RATE.test(sentence)) out.push(...unreadFigures(sentence, UNIT_PATTERNS));
    if (out.length === 0 && RATE.test(sentence) && new RegExp(`\\d|${B}${WORD}${E}`, 'iu').test(sentence)) {
        out.push({ kind: 'volume', amount: null, basis: null, rate: null, raw: sentence.trim().toLowerCase() });
    }
    for (const re of [EVERY_SOLUTION, OF_A_PRODUCT, SPRAY_WITH]) {
        for (const strength of sentence.matchAll(re)) out.push(...percents(strength[0]));
    }
    out.push(...ratios(sentence).filter((r) => DILUTED.test(sentence) || (r.mixed && MIXED.test(sentence))));
    return out;
}

/** «20% карбамид», «2% от разтвора»: not «35% влажност» or «14% влага в зърното». */
const OF_A_PRODUCT = new RegExp(
    `${B}${DIGITS}\\s?(?:%|процент\\p{L}*|per\\s?cent)\\s+(?:(?!от${E}|влаж|влаг|кълня|покрит|humid|moist|germin)\\p{L}+\\s+)?`
        + '(?:препарат|раундъп|глифозат|карбамид|амониев|селитр|тор(?:ове|а|ът)?(?!\\p{L})|сяр|син камък|меден|оцет|сапун'
        + '|(?:хербицид|фунгицид|инсектицид)|glyphosate|roundup|urea|sulphur|sulfur|copper|vinegar|soap|(?:herbi|fungi|insecti)cide)',
    'giu',
);
/** «Пръскайте листата с 2%»: the strength of what is sprayed. */
const SPRAY_WITH = new RegExp(
    `${B}(?:(?:на|о)?пръск\\p{L}*|третира\\p{L}*|spray\\p{L}*|treat\\p{L}*)(?:\\s+\\p{L}+){0,3}?\\s+(?:с|със|with)\\s+${DIGITS}\\s?(?:%|процент\\p{L}*|per\\s?cent)`,
    'giu',
);
/** «1:100», «1 към 100», in a sentence about diluting. A fertiliser's «15:15:15» is not one. */
const DILUTED = new RegExp(`${B}(?:разре[дж]|разтв|съотношен|концентрац|dilut|solution|ratio|concentrat)`, 'iu');
/** "A 1:100 mix": the word alone is too common to look for more than a written ratio beside it. */
const MIXED = new RegExp(`${B}(?:смес|mix)`, 'iu');
const ONE = '(?:1|едно|един|една|one)';
/** «100», «сто», "a hundred". */
const OTHER_SIDE = `(\\d+|(?:a\\s)?${WORD}(?:[\\s-](?:(?:и|and)\\s)?${WORD}){0,2})`;
const NOT_A_SIDE = `(?![\\p{L}\\p{N}]|[:/]\\d|\\s?-?(?:${[...UNITS, ...TIMES].map(([u]) => u).join('|')}|times|applications|пъти|третирания)${E})`;
const RATIO = new RegExp(`(?<![\\p{L}\\p{N}:/.,])${ONE}(?:\\s?([:/])\\s?|\\s?(?:към|to)\\s)${OTHER_SIDE}${NOT_A_SIDE}`, 'giu');
/** «1 част препарат и 100 части вода», "1 part to 100 parts". Not a potting soil. */
const PARTS = new RegExp(`${B}${ONE}\\s(?:част|part)[,:]?\\s(?:\\p{L}+[,:]?\\s){0,5}?${OTHER_SIDE}\\s(?:части|parts)${E}`, 'giu');
const SOIL = new RegExp(`${B}(?:торф|пясък|пръст|почв|компост|перлит|peat|sand|soil|compost|perlite)`, 'iu');
const LARGE: Readonly<Record<string, number>> = { hundred: 100, thousand: 1000, хиляда: 1000 };

function ratios(text: string): Array<Figure & { mixed?: boolean }> {
    const figure = (m: RegExpMatchArray, side: string, mixed: boolean) => {
        const word = side.toLowerCase().replace(/^a\s/, '');
        const amount = /^\d+$/.test(word) ? Number(word) : LARGE[word] ?? readWords(word);
        return { kind: 'ratio' as const, amount, basis: null, rate: null, raw: m[0].toLowerCase(), mixed };
    };
    return [
        ...[...text.matchAll(RATIO)].map((m) => figure(m, m[2], m[1] !== undefined)),
        ...(SOIL.test(text) ? [] : [...text.matchAll(PARTS)].map((m) => figure(m, m[1], true))),
    ];
}

const EVERY_SOLUTION = new RegExp(PERCENT_SOLUTION.source, 'giu');
const PERCENT = figurePattern(PER_CENT);
const IN_WORD = new RegExp(`${B}${PERCENT_IN_WORD}`, 'giu');
const PREFIXES: Readonly<Record<string, number>> = { полу: 0.5, едно: 1, дву: 2, три: 3, четири: 4, пет: 5, шест: 6, седем: 7, осем: 8, десет: 10 };

function percents(text: string): Figure[] {
    const figure = (amount: number | null, raw: string) =>
        ({ kind: 'percent' as const, amount, basis: null, rate: null, raw: raw.toLowerCase() });
    return [
        ...matches(text, PERCENT).flatMap((m) => m.amounts.map((amount) => figure(amount, m.raw))),
        ...[...text.matchAll(IN_WORD)].map((m) => figure(PREFIXES[m[1].toLowerCase()], m[0])),
    ];
}

/** «карантинен срок: 14», "PHI 7": a period with its unit left out. */
const BARE_PERIOD = new RegExp(
    `(?:карантин\\p{L}*\\s(?:срок|период)\\p{L}*|${B}(phi|rei|re-?entry|повторно (?:на)?влизане)`
        + `|${B}(?:срок|интервал)\\p{L}*\\s(?:до|преди)\\s(?:жътв|прибир|беритб|коситб)\\p{L}*|harvest interval|days to harvest|withdrawal period)`
        + `[^.\\d]{0,25}(\\d+)(?!\\d|[.,]\\d|\\s?[-–—]?\\s?(?:\\d|${TIMES.map(([u]) => u).join('|')}))`,
    'giu',
);

const HARVEST = '(?:о)?жън\\p{L}*|жътв\\p{L}*|прибир\\p{L}*|прибер\\p{L}*|(?:о|на)?бер(?:а|е|ем|ете|ат|еш|и)|беритб\\p{L}*|реколт\\p{L}*'
    + '|(?:о)?кос(?:я|иш|и|им|ите|ят|ете|ене|енето)|коситб\\p{L}*|откъсн\\p{L}*|късайте'
    + '|ям|яде\\p{L}*|ядат|яж(?:те)?|консум\\p{L}*|паша\\p{L}*|пасат|животн\\p{L}*|добитъ\\p{L}*'
    + '|harvest\\p{L}*|pick(?:ed|ing)?|mow\\p{L}*|cut(?:ting)?\\s(?:the\\s)?(?:hay|grass|forage|silage|alfalfa|crop)'
    + '|eat(?:en|ing)?|consum\\p{L}*|graz\\p{L}*|livestock|animals?|cattle';
const ENTRY = '(?:на)?влиз\\p{L}*|вл[ея]з\\p{L}*|re-?enter\\p{L}*|re-?entry|rei|enter(?:ed|ing)?|(?:keep|stay)(?:ing)?\\s(?:\\p{L}+\\s){0,3}?out';
const HARVEST_WORD = new RegExp(`${B}(?:${HARVEST})${E}`, 'iu');
const ENTRY_WORD = new RegExp(`${B}(?:${ENTRY})${E}`, 'iu');
const RE_ENTRY = new RegExp(`${B}(?:повторно (?:на)?влизане|re-?entry|rei${E})`, 'giu');
const SPRAYED = new RegExp(
    `${B}(?:(?:на|о)?пръск\\p{L}*|третир\\p{L}*|прил(?:ага|ож)\\p{L}*|препарат\\p{L}*|(?:пести|херби|фунги|инсекти)цид\\p{L}*`
        + `|spray\\p{L}*|treat(?:ed|ing|ment|ments)?|appl(?:y|ied|ying|ications?)|(?:pesti|herbi|fungi|insecti)cides?)${E}`,
    'iu',
);
const WAIT = new RegExp(`${B}(?:изчак\\p{L}*|чака(?:м|йте|ме)|wait(?:ing)?)${E}`, 'iu');
const TREATMENT = '(?:(?:на|о)?пръск|третир|прилага|прилож|spray|treat|applic)\\p{L}*';
/** A word or two between «след» and what it is after, which is not «и» or «преди». */
const WORD_OR_TWO = `(?:(?!(?:преди|до|за|и|или|before|until|to|and|or)${E})\\p{L}+\\s){0,2}`;
/** «След последното пръскане», «от последното третиране», "of spraying". */
const AFTER_TREATMENT = new RegExp(`${B}(?:след|от|after|following|from|since|of)\\s${WORD_OR_TWO}${TREATMENT}`, 'iu');
/** From one thing to another: «след», "within 5 days of", «между пръскането и беритбата». */
const AFTER = new RegExp(
    `${B}(?:след|преди|after|before|until|within\\s(?:\\S+\\s){1,4}?of|(?:между|between)\\s(?:\\p{L}+\\s){1,4}?(?:и|and))${E}`,
    'iu',
);
/**
 * «10 дни след узряване», «2 дни след дъжд», «2 седмици след жътва»: counted from
 * the crop, the weather or the harvest itself, not from a treatment.
 */
const AFTER_SOMETHING_ELSE = new RegExp(
    `${B}(?:след|after)\\s${WORD_OR_TWO}(?:зрял|узр|съзр|пожълт|изклас|цъфт|прецъфт|поник|сеит|засяв|братен|налив|дъжд|валеж|полив|напоя|слан|роса`
        + '|жътв|прибир|беритб|коситб'
        + '|matur|ripen|yellow|heading|flower|emerg|sowing|seeding|rain|irrigat|frost|harvest)',
    'iu',
);
/** «Спрете поливането 14 дни преди жътва»: a harvest date, with no treatment in it. */
const WATERING = new RegExp(`${B}(?:полив|напоя|irrigat)`, 'iu');
/** What else a length of time is said of. It never takes a waiting period from its neighbours or the question. */
const OTHER_WORK = new RegExp(
    `${B}(?:обхо[жд]|огле[дж]|наблюд|полив|напоя|действ|защит|узр|зре[еяй]|поник|цъфт`
        + `|scout|inspect|irrigat|lasts?${E}|protect|persist|matur|ripen|emerg|flower)`,
    'iu',
);
/** The next treatment: «повторете след 7 дни», never «повторно влизане» or «между пръскането и жътвата». */
const REPEAT = new RegExp(
    `${B}(?:повтор(?:ете|и|им|ят|ени\\p{L}*|я)|повторн\\p{L}*\\s(?:пръск|трет|прил)\\p{L}*|(?:следващ|втор|нов)\\p{L}*\\s(?:пръск|трет)\\p{L}*`
        + `|между\\s(?:две\\s|отделните\\s)?(?:пръск|трет)\\p{L}*(?!\\p{L}|\\s(?:и|до)\\s)|repeat\\p{L}*|re-?(?:spray|treat|appl)\\p{L}*|between\\s(?:sprays|treatments|applications))${E}`,
    'iu',
);
const INTERVAL = new RegExp(`${B}(?:интервал\\p{L}*|intervals?)${E}`, 'iu');
const CLAUSE = /[;,]\s+(?:(?:а|но|и|като|and|but|while)\s+)?/u;

/**
 * What a length of time in this text is for. `sprayed`: the whole answer or
 * passage is about a treatment, so «берете след 3 дни» in it is a waiting period
 * while «прибира се 40 дни след изкласяване» elsewhere is not. `other`: the text
 * says it is for something else.
 */
function subjectOf(text: string, sprayed: boolean): Subject | 'other' {
    const period = WAITING_PERIOD.test(text);
    if (!period && AFTER_SOMETHING_ELSE.test(text) && !AFTER_TREATMENT.test(text)) return 'other';
    const waits = period || WAIT.test(text) || (sprayed && (AFTER.test(text) || AFTER_TREATMENT.test(text)));
    const entry = waits && ENTRY_WORD.test(text);
    const harvest = (waits && HARVEST_WORD.test(text)) || (period && WAITING_PERIOD.test(text.replace(RE_ENTRY, ' ')));
    if ((harvest || entry) && !period && WATERING.test(text) && !SPRAYED.test(text)) return 'other';
    if (harvest && entry) return 'waiting';
    if (harvest) return 'harvest';
    if (entry) return 'entry';
    if (REPEAT.test(text)) return 'repeat';
    if (INTERVAL.test(text)) return 'interval';
    return OTHER_WORK.test(text) ? 'other' : null;
}

const waitingOnly = (s: Subject | 'other') => (s === 'harvest' || s === 'entry' || s === 'waiting' ? s : null);

/** «Седмица след пръскането», "a day after": one, with no number written. */
const ONE_UNIT = new RegExp(
    '(?<!(?:(?:всек|същ|следващ|последн|през|календарн|работн|пълн|цел|each|every|next|same|last|calendar|working|full|clear|first|second|third|this|that)\\p{L}*'
        + `|\\p{L}*(?:ия|ият|th)|\\d+-?\\p{L}{0,3}|${WORD})\\s)${B}(ден|седмица|месец|day|week|month)\\s(?:след|преди|after|before)${E}`,
    'giu',
);
const UNIT_HOURS: Readonly<Record<string, number>> = { ден: 24, day: 24, седмица: 168, week: 168, месец: 720, month: 720 };
/** «На 5-ия ден», «на седмия ден», "on the 7th day". */
const ORDINALS: Readonly<Record<string, number>> = {
    втор: 2, трет: 3, четвърт: 4, пет: 5, шест: 6, седм: 7, осм: 8, девет: 9, десет: 10,
    четиринадесет: 14, четиринайсет: 14, двадесет: 20, двайсет: 20, тридесет: 30, трийсет: 30,
    second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, fourteenth: 14,
};
const NTH_DAY = new RegExp(
    `${B}(?:(\\d+)-?(?:[втрм]?(?:и|ия|ият)|st|nd|rd|th)|(${Object.keys(ORDINALS).join('|')})(?:и|ия|ият)?)\\s(?:ден|day)${E}`,
    'giu',
);

function looseTimes(sentence: string): Array<{ amount: number; raw: string; start: number }> {
    return [
        ...[...sentence.matchAll(ONE_UNIT)].map((m) => ({ amount: UNIT_HOURS[m[1].toLowerCase()], raw: m[0], start: m.index })),
        ...[...sentence.matchAll(NTH_DAY)].map((m) => ({
            amount: 24 * (m[1] ? Number(m[1]) : ORDINALS[m[2].toLowerCase()]), raw: m[0], start: m.index,
        })),
    ];
}

const givesTime = (sentence: string) =>
    TIME_PATTERNS.some(({ re }) => new RegExp(re.source, 'iu').test(sentence)) || new RegExp(BARE_PERIOD.source, 'iu').test(sentence);
/** «За пшеница той е 28 дни», «28 дни.»: goes on with what the sentence before named. */
const GOES_ON = /^\s*(?:(?:за|при|на|той|тя|това|срокът|обикновено|it|this|for|on|in|usually)\s|(?:\S+\s){0,3}\S+\s*$)/iu;

/**
 * What a sentence takes from its neighbours when it does not say itself: a waiting
 * period the one before names without its length, or the harvest or entry the one
 * after allows («Изчакайте 5 дни. След това може да берете.»).
 */
function inherited(sentences: readonly string[], i: number): Subject {
    const [previous, sentence, next] = [sentences[i - 1], sentences[i], sentences[i + 1]];
    if (previous && WAITING_PERIOD.test(previous) && !givesTime(previous) && GOES_ON.test(sentence)) return waitingOnly(subjectOf(previous, true));
    if (next && WAIT.test(sentence) && !givesTime(next)) return waitingOnly(subjectOf(`${sentence} ${next}`, true));
    return null;
}

/**
 * The lengths of time each sentence states, and what each is for: what its own
 * clause says, else the clause before it («срок: пшеница – 28 дни; ечемик – 35
 * дни»), else the sentence, its neighbours, and last what was `asked`.
 */
function timeFigures(sentences: readonly string[], sprayed: boolean, asked: Subject = null): Figure[][] {
    let stated = false;
    return sentences.map((sentence, i) => {
        const clauses: Array<{ end: number; own: Subject | 'other' }> = [];
        let from = 0;
        for (const part of sentence.split(CLAUSE)) {
            from = sentence.indexOf(part, from) + part.length;
            clauses.push({ end: from, own: subjectOf(part, sprayed) });
        }
        const says = (c: { own: Subject | 'other' }) => c.own !== null && c.own !== 'other';
        // The same for every length in the sentence, so worked out once.
        let sentenceSays: Subject | undefined;
        const fromSentence = (): Subject => {
            const whole = subjectOf(sentence, sprayed);
            return waitingOnly(whole) ?? inherited(sentences, i) ?? asked ?? (whole === 'other' ? null : whole);
        };
        const subjectAt = (index: number): Subject => {
            const at = Math.max(0, clauses.findIndex((c) => index < c.end));
            const { own } = clauses[at];
            if (own === 'other') return null;
            // An interval nobody named is the period that was asked for, until the answer has given one.
            if (own === 'interval') return asked && !stated && !clauses.slice(0, at).some((c) => waitingOnly(c.own)) ? asked : own;
            if (own !== null) return own;
            const before = clauses.slice(0, at).reverse().find(says)?.own as Subject | undefined;
            if (before) return before;
            if (sentenceSays === undefined) sentenceSays = fromSentence();
            return sentenceSays;
        };

        const out: Figure[] = [];
        const add = (amount: number | null, raw: string, subject: Subject, loose?: boolean) =>
            out.push({ kind: 'time', amount, basis: null, rate: null, subject, raw: raw.toLowerCase(), loose });
        for (const { re, size } of TIME_PATTERNS) {
            for (const m of matches(sentence, re)) {
                const subject = subjectAt(m.start);
                for (const n of m.amounts) add(n === null ? null : n * size, m.raw, subject);
            }
        }
        for (const t of looseTimes(sentence)) add(t.amount, t.raw, subjectAt(t.start), true);
        for (const m of sentence.matchAll(BARE_PERIOD)) {
            // A re-entry period is given in hours, a pre-harvest one in days.
            const entry = m[1] !== undefined && m[1].toLowerCase() !== 'phi';
            add(Number(m[2]) * (entry ? 1 : 24), m[0], entry ? 'entry' : 'harvest');
        }
        if (asked || WAITING_PERIOD.test(sentence)) {
            const subject = subjectAt(0);
            out.push(...unreadFigures(sentence, TIME_PATTERNS).map((f) => ({ ...f, subject })));
        }
        stated ||= out.some(isWaiting);
        return out;
    });
}
const isWaiting = (f: Figure) => waitingOnly(f.subject ?? null) !== null;

const same = (a: number | null, b: number | null) =>
    a !== null && b !== null && Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));

function supports(source: Figure, claimed: Figure): boolean {
    if (source.kind !== claimed.kind) return false;
    if (claimed.kind === 'time') return same(source.amount, claimed.amount) && sameSubject(source, claimed);
    // The answer names no basis: the same amount is enough, unless the passage
    // counts one («300 мл на 10 декара») that the answer left out. It names one:
    // the passage must name the same one, and the rates must be equal.
    if (claimed.basis === null) return !source.counted && same(source.amount, claimed.amount);
    return source.basis === claimed.basis && same(source.rate, claimed.rate);
}

function sameSubject(source: Figure, claimed: Figure): boolean {
    if (claimed.subject === 'repeat' || claimed.subject === 'interval') return !isWaiting(source);
    if (!isWaiting(claimed)) return true;
    return source.subject === claimed.subject || (isWaiting(source) && (source.subject === 'waiting' || claimed.subject === 'waiting'));
}

function normalise(text: string): string {
    return joinThousands(text.replace(/\[[\d\s,;–—-]+\]/g, ' ').replace(/[ \t\u00a0\u202f]+/g, ' '))
        // «300 мл. Това е на декар.» is one statement.
        .replace(BASIS_AFTER, ' ')
        // «По 30 г под всяко дърво» is per tree; «под 10 дка» is a size.
        .replace(UNDER_EACH, 'на $1');
}
const BASIS_AFTER = new RegExp(`\\s?[.!]\\s(?:това е|тоест|this is|that is)\\s(?=(?:на|за|per|for)\\s)`, 'giu');
const UNDER_EACH = new RegExp(`${B}(?:под|under)\\s((?:вс[ея]к\\p{L}*\\s|each\\s|every\\s)?(?:дърв|храст|растени|корен|стрък|tree|bush|plant))`, 'giu');

/** The 1-based numbers an answer cites, up to `last`: `[1]`, `[1][2]`, `[1, 2]` or `[1-3]`. */
export function citedSourceNumbers(answer: string, last: number): Set<number> {
    const out = new Set<number>();
    for (const m of answer.matchAll(/\[(\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*)\]/g)) {
        for (const part of m[1].split(/[,;]/)) {
            const ends = part.split(/[–—-]/).map(Number);
            for (let n = Math.max(1, Math.min(...ends)); n <= Math.min(last, Math.max(...ends)); n++) out.add(n);
        }
    }
    return out;
}

export interface StatedFigures {
    /** Amounts of product, rates, strengths and dilutions. A yield is not one. */
    doses: number;
    /** Pre-harvest and re-entry periods, whatever they are called. */
    waitingPeriods: number;
}

/** What the question asks for: a waiting period, a harvest, an entry or a repeat. */
function askedPeriod(question: string): { subject: Subject; sprayed: boolean } {
    const text = normalise(question);
    const sprayed = SPRAYED.test(text) || WAITING_PERIOD.test(text) || AFTER_A_NAME.test(text);
    const subject = subjectOf(text, sprayed);
    return { subject: subject === 'other' || subject === 'interval' ? null : subject, sprayed };
}

/** The figures of an answer to `question`, sentence by sentence. */
function claims(answer: string, question: string): Array<{ doses: Figure[]; times: Figure[]; waiting: number }> {
    const text = normalise(answer);
    const sentences = splitSentences(text);
    const asked = askedPeriod(question);
    const times = timeFigures(sentences, asked.sprayed || SPRAYED.test(text), asked.subject);
    const { per, farm } = askedArea(question);
    let area = per;
    return sentences.map((s, i) => {
        const doses = doseFigures(withoutYieldFigures(s), area, farm);
        area = persIn(s).filter((p) => p.linked && isArea(p)).at(-1) ?? area;
        const said = times[i].filter((f) => !f.loose || isWaiting(f));
        return { doses, times: said, waiting: said.filter((f) => isWaiting(f) || WAITING_PERIOD.test(s)).length };
    });
}

/** What an answer states that a farmer could act on, whatever was asked. */
export function statedFigures(answer: string, question = ''): StatedFigures {
    const all = claims(answer, question);
    return {
        doses: all.reduce((n, s) => n + s.doses.length, 0),
        waitingPeriods: all.reduce((n, s) => n + s.waiting, 0),
    };
}

export type SupportFailure = 'uncited' | 'unsupported-figure';

/**
 * `null` when the answer cites at least one of its sources and every dose and
 * length of time in it is in a cited one; otherwise why not. An amount that
 * names no area is read per the one the answer named last, or the QUESTION
 * asked about: «3 л» to «Колко на декар?» says 3 л/дка. A length of time that
 * does not say what it is for is for what the question asked.
 *
 * A passage's own times are read as if it spoke of a treatment, because a label's
 * row («Harvest: 28 days after») often does not say so.
 */
export function checkAnswerSupport(
    answer: string,
    sources: ReadonlyArray<{ text: string }>,
    question = '',
): SupportFailure | null {
    const cited = [...citedSourceNumbers(answer, sources.length)];
    if (cited.length === 0) return 'uncited';

    const passages = cited.map((n) => normalise(sources[n - 1].text));
    const known: Figure[] = passages.flatMap((p) => {
        const sentences = splitSentences(p);
        return [...sentences.flatMap((s) => [...doseFigures(s), ...percents(s), ...ratios(s)]), ...timeFigures(sentences, true).flat()];
    });
    const words = passages.join('\n').toLowerCase();
    for (const { doses, times } of claims(answer, question)) {
        for (const claimed of [...doses, ...times]) {
            const read = claimed.amount !== null && (claimed.basis === null || claimed.rate !== null);
            if (!(read ? known.some((k) => supports(k, claimed)) : words.includes(claimed.raw))) return 'unsupported-figure';
        }
    }
    return null;
}
