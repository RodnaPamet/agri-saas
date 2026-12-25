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
 * passage does not support «карантинният срок е 7 дни» in the answer.
 *
 * Two limits. A dose in a unit that is not listed below («две кофи») is not
 * seen. And it does NOT check that the passage's figure is for the same product
 * or crop.
 * Pure: no model, no database.
 */
import {
    AREA,
    B,
    CUBE,
    DIGITS,
    E,
    NUMBER_WORDS,
    PERCENT_SOLUTION,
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
    | 'cap' | 'oz' | 'gal' | 'pint' | 'quart'
    | keyof typeof SPOONFUL;

/** What a length of time is for. `waiting`: a waiting period, harvest or entry not said. */
type Subject = 'harvest' | 'entry' | 'waiting' | 'repeat' | null;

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
    ['pints?', 'pint', 1],
    ['quarts?', 'quart', 1],
    ...(Object.keys(SPOONFUL) as Array<keyof typeof SPOONFUL>).map((kind) => [SPOONFUL[kind], kind, 1] as const),
];
/** Tonnes are a dose only per area (manure, lime); a bare «3 тона» is a load. */
const TONNE = 'т|тон\\p{L}*|t|tonnes?|tons?';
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

/**
 * How many of what an amount is per: «10», «десет», «десетте», «сто и петдесет».
 * A range or a count this cannot read gives no rate at all (`readCount`).
 */
const NUM = `(?:${DIGITS}(?:-?т[еа])?|${WORD}(?:т[еа])?${E})`;
const COUNT = `(${NUM}(?:(?:\\s?[-–—]\\s?|\\s+(?:(?:до|и|или|to|or|and)\\s+)?)${NUM}){0,4})`;
const PREPOSITION = 'на|за|в|във|към|per|a|an|in|to|for|each|every';
/** Between the preposition and the count: «на площ от 10 дка», «на всеки 10 дка». */
const FILLER = `(?:(?:площ\\p{L}*(?:\\s+от)?|блок\\p{L}*\\s+от|вс[ея]к\\p{L}*|an\\s+area\\s+of|the|each|every)\\s+)?`;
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

/** The one area a question asks about: «Колко Фалкон на декар?». */
function askedArea(question: string): Per | null {
    const areas = persIn(normalise(question)).filter((p) => p.linked && isArea(p));
    return new Set(areas.map((p) => `${p.basis}:${p.size}`)).size === 1 ? areas[0] : null;
}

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
 * area named earlier, for an amount in a sentence that names nothing itself.
 */
function doseFigures(sentence: string, before: Per | null = null): Figure[] {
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
        return pick(free) ?? pick(pers) ?? before;
    });

    const out: Figure[] = [];
    found.forEach(({ m, kind, size, end, direct }, i) => {
        // The water or seed another amount is per is not an amount of its own.
        if (!direct && chosen.some((p, j) => j !== i && p && p !== before && !isArea(p) && overlaps(p, m.start, end))) return;
        const per = chosen[i];
        const said = per && per !== before ? sentence.slice(Math.min(per.start, m.start), Math.max(per.end, end)) : m.raw;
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
    if (DILUTED.test(sentence)) out.push(...ratios(sentence));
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
const DILUTED = new RegExp(`${B}(?:разре[дж]|разтв|съотношен|dilut|solution|ratio)`, 'iu');
const RATIO = /(?<![\p{L}\p{N}:.,])1\s?(?::|към\s|to\s)\s?(\d+)(?![\p{L}\p{N}]|:\d)/giu;

function ratios(text: string): Figure[] {
    return [...text.matchAll(RATIO)].map((m) => ({
        kind: 'ratio' as const, amount: Number(m[1]), basis: null, rate: null, raw: m[0].toLowerCase(),
    }));
}

const EVERY_SOLUTION = new RegExp(PERCENT_SOLUTION.source, 'giu');
const PERCENT = figurePattern('%|процент\\p{L}*|per\\s?cent');

function percents(text: string): Figure[] {
    return matches(text, PERCENT).flatMap((m) =>
        m.amounts.map((amount) => ({
            kind: 'percent' as const, amount, basis: null, rate: null, raw: m.raw.toLowerCase(),
        })),
    );
}

/** «карантинен срок: 14», "PHI 7": a period with its unit left out. */
const BARE_PERIOD = new RegExp(
    `(?:карантин\\p{L}*\\s(?:срок|период)\\p{L}*|${B}(phi|rei|re-?entry|повторно (?:на)?влизане)|pre-?harvest interval)`
        + `[^.\\d]{0,25}(\\d+)(?!\\d|[.,]\\d|\\s?[-–—]?\\s?(?:\\d|${TIMES.map(([u]) => u).join('|')}))`,
    'giu',
);

const HARVEST = '(?:о)?жън\\p{L}*|жътв\\p{L}*|прибир\\p{L}*|прибер\\p{L}*|(?:о|на)?бер(?:а|е|ем|ете|ат|еш|и)|беритб\\p{L}*|реколт\\p{L}*'
    + '|ям|яде\\p{L}*|ядат|яж(?:те)?|консум\\p{L}*|паша\\p{L}*|harvest\\p{L}*|pick(?:ed|ing)?|eat(?:en|ing)?|consum\\p{L}*|graz\\p{L}*';
const ENTRY = '(?:на)?влиз\\p{L}*|влез\\p{L}*|re-?enter\\p{L}*|re-?entry|rei|enter(?:ed|ing)?';
const HARVEST_WORD = new RegExp(`${B}(?:${HARVEST})${E}`, 'iu');
const ENTRY_WORD = new RegExp(`${B}(?:${ENTRY})${E}`, 'iu');
const RE_ENTRY = new RegExp(`${B}(?:повторно (?:на)?влизане|re-?entry|rei${E})`, 'giu');
const SPRAYED = new RegExp(
    `${B}(?:(?:на|о)?пръск\\p{L}*|третир\\p{L}*|препарат\\p{L}*|(?:пести|херби|фунги|инсекти)цид\\p{L}*`
        + `|spray\\p{L}*|treat(?:ed|ing|ment|ments)?|application|(?:pesti|herbi|fungi|insecti)cides?)${E}`,
    'iu',
);
const WAIT = new RegExp(`${B}(?:изчак\\p{L}*|чака(?:йте|м|ме)|wait(?:ing)?)${E}`, 'iu');
const AFTER = new RegExp(`${B}(?:след|преди|after|before|until)${E}`, 'iu');
/** «10 дни след узряване», «2 дни след дъжд»: counted from the crop or the weather, not from a treatment. */
const AFTER_SOMETHING_ELSE = new RegExp(
    `${B}(?:след|after)\\s(?:\\p{L}+\\s)?(?:зрял|узр|съзр|пожълт|изклас|цъфт|прецъфт|поник|сеит|засяв|братен|налив|дъжд|валеж|полив|напоя|слан|роса`
        + '|matur|ripen|yellow|heading|flower|emerg|sowing|seeding|rain|irrigat|frost)',
    'iu',
);
/** The next treatment: «повторете след 7 дни», never «повторно влизане». */
const REPEAT = new RegExp(
    `${B}(?:повтор(?:ете|и|им|ят|ени\\p{L}*|я)|повторн\\p{L}*\\s(?:пръск|трет|прил)\\p{L}*|(?:следващ|втор|нов)\\p{L}*\\s(?:пръск|трет)\\p{L}*`
        + `|между\\s(?:две\\s|отделните\\s)?(?:пръск|трет)\\p{L}*|repeat\\p{L}*|re-?(?:spray|treat|appl)\\p{L}*|between\\s(?:sprays|treatments|applications))${E}`,
    'iu',
);
const CLAUSE = /[;,]\s+(?:(?:а|но|и|като|and|but|while)\s+)?/u;

/**
 * What a length of time in this text is for. `sprayed`: the whole answer or
 * passage is about a treatment, so «берете след 3 дни» in it is a waiting period
 * while «прибира се 40 дни след изкласяване» elsewhere is not.
 */
function subjectOf(text: string, sprayed: boolean): Subject {
    const period = WAITING_PERIOD.test(text);
    if (!period && AFTER_SOMETHING_ELSE.test(text)) return null;
    const waits = period || WAIT.test(text) || (sprayed && AFTER.test(text));
    const entry = waits && ENTRY_WORD.test(text);
    const harvest = (waits && HARVEST_WORD.test(text)) || (period && WAITING_PERIOD.test(text.replace(RE_ENTRY, ' ')));
    if (harvest && entry) return 'waiting';
    if (harvest) return 'harvest';
    if (entry) return 'entry';
    return REPEAT.test(text) ? 'repeat' : null;
}

function timeFigures(sentence: string, sprayed: boolean): Figure[] {
    const out: Figure[] = [];
    const whole = subjectOf(sentence, sprayed);
    // «Карантинен срок 14 дни, повторете след 7 дни»: each clause for itself.
    const subjectAt = (index: number): Subject => {
        let from = 0;
        for (const part of sentence.split(CLAUSE)) {
            const start = sentence.indexOf(part, from);
            from = start + part.length;
            if (index < from) return subjectOf(part, sprayed) ?? (REPEAT.test(sentence) && whole !== 'repeat' ? null : whole);
        }
        return whole;
    };
    for (const { re, kind, size } of TIME_PATTERNS) {
        for (const m of matches(sentence, re)) {
            const subject = subjectAt(m.start);
            for (const n of m.amounts) {
                const amount = n === null ? null : n * size;
                out.push({ kind, amount, basis: null, rate: null, subject, raw: m.raw.toLowerCase() });
            }
        }
    }
    for (const m of sentence.matchAll(BARE_PERIOD)) {
        // A re-entry period is given in hours, a pre-harvest one in days.
        const entry = m[1] !== undefined && m[1].toLowerCase() !== 'phi';
        out.push({
            kind: 'time', amount: Number(m[2]) * (entry ? 1 : 24), basis: null, rate: null,
            subject: entry ? 'entry' : 'harvest', raw: m[0].toLowerCase(),
        });
    }
    if (WAITING_PERIOD.test(sentence)) {
        out.push(...unreadFigures(sentence, TIME_PATTERNS).map((f) => ({ ...f, subject: whole })));
    }
    return out;
}
const isWaiting = (f: Figure) => f.subject === 'harvest' || f.subject === 'entry' || f.subject === 'waiting';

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
    if (claimed.subject === 'repeat') return !isWaiting(source);
    if (!isWaiting(claimed)) return true;
    return source.subject === claimed.subject || (isWaiting(source) && (source.subject === 'waiting' || claimed.subject === 'waiting'));
}

function normalise(text: string): string {
    return joinThousands(text.replace(/\[[\d\s,;–—-]+\]/g, ' ').replace(/[ \t\u00a0\u202f]+/g, ' '));
}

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

/** What an answer states that a farmer could act on, whatever was asked. */
export function statedFigures(answer: string): StatedFigures {
    const text = normalise(answer);
    const sprayed = SPRAYED.test(text);
    let doses = 0;
    let waitingPeriods = 0;
    for (const s of splitSentences(text)) {
        doses += doseFigures(withoutYieldFigures(s)).length;
        waitingPeriods += timeFigures(s, sprayed).filter((f) => isWaiting(f) || WAITING_PERIOD.test(s)).length;
    }
    return { doses, waitingPeriods };
}

export type SupportFailure = 'uncited' | 'unsupported-figure';

/**
 * `null` when the answer cites at least one of its sources and every dose and
 * length of time in it is in a cited one; otherwise why not. An amount that
 * names no area is read per the one the answer named last, or the QUESTION
 * asked about: «3 л» to «Колко на декар?» says 3 л/дка.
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
        const sprayed = SPRAYED.test(p);
        return splitSentences(p).flatMap((s) => [...doseFigures(s), ...timeFigures(s, sprayed), ...percents(s), ...ratios(s)]);
    });
    const words = passages.join('\n').toLowerCase();
    const text = normalise(answer);
    const sprayed = SPRAYED.test(text);
    let area = askedArea(question);
    for (const s of splitSentences(text)) {
        for (const claimed of [...doseFigures(withoutYieldFigures(s), area), ...timeFigures(s, sprayed)]) {
            const read = claimed.amount !== null && (claimed.basis === null || claimed.rate !== null);
            if (!(read ? known.some((k) => supports(k, claimed)) : words.includes(claimed.raw))) return 'unsupported-figure';
        }
        area = persIn(s).filter((p) => p.linked && isArea(p)).at(-1) ?? area;
    }
    return null;
}
