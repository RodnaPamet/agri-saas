/**
 * What every figure of an answer or a passage has in common: numbers in digits
 * and words, a number beside its unit, and a unit whose number cannot be read.
 * `dose-figures.ts` and `time-figures.ts` say which figures there are;
 * `answer-support.ts` compares them.
 */
import { B, DIGITS, E, NUMBER_WORDS, SPOONFUL } from './prescriptions';

export type Kind =
    | 'volume' | 'mass' | 'time' | 'dry' | 'percent' | 'ratio' | 'treatments' | 'raise'
    | 'ppm' | 'pack' | 'cap' | 'oz' | 'gal' | 'pint' | 'quart'
    | keyof typeof SPOONFUL;

/**
 * What a length of time is for. `waiting`: a waiting period, harvest or entry not
 * said. `interval`: «интервал 10-14 дни», with nothing said about between what.
 */
export type Subject = 'harvest' | 'entry' | 'waiting' | 'repeat' | 'interval' | null;

export interface Figure {
    kind: Kind;
    /** In ml, g, hours or per cent; `null` when the number could not be read. */
    amount: number | null;
    /** What the amount is per: `decare`, `acre`, `water`, `mass`, a thing. `null`: the text does not say. */
    basis: string | null;
    /** `amount` per ONE decare, acre, litre of water, kilogram or thing. */
    rate: number | null;
    /** The passage counts what it is per: «300 мл на 10 декара». */
    counted?: boolean;
    /** Water or spray mix, not product: «20-40 л/дка работен разтвор». */
    water?: boolean;
    /**
     * A per cent of something that is not a solution: moisture, cover, protein. In an
     * answer: the question asked for one, so one supports it.
     */
    ofSomething?: boolean;
    /** Both ends of one stated range share this. */
    range?: object;
    /** What it comes to per decare or acre if it is for the whole area the farmer named. */
    total?: { basis: string; rate: number };
    subject?: Subject;
    /** The text says it is a wait, not only that a harvest and a time stand together. */
    sure?: boolean;
    /** «седмица след», «на 5-ия ден»: looked at in an answer only as a waiting period. */
    loose?: boolean;
    /** As written, lower-cased: the only support an unread number can have. */
    raw: string;
}

const FRACTIONS: Readonly<Record<string, number>> = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3 };
/** Number words that only mean something with a neighbour, or say no number. */
const UNREAD_WORDS = 'няколко|стотина|хиляда|хиляди|стотин|хил|hundred|thousand|several|few|dozen';
export const WORD = `(?:${Object.keys(NUMBER_WORDS).join('|')}|${UNREAD_WORDS})`;

/** «200», «200-300», «от 200 до 300», «200 или 300», "between 2 and 3". */
export const RANGE = `(${DIGITS})(?:(?:\\s?[-–—]\\s?|\\s+(?:до|и|или|to|and|or)\\s+)(${DIGITS}))?`;
/** One or more number words, with or without digits before them: «2 хиляди», "two hundred". */
const WORDS = `((?:(?:${DIGITS}|${WORD})\\s+(?:(?:и|and)\\s+)?){0,3}${WORD})`;
/** «две до три», "two or three": the lower end of a range in words. */
const LOW_WORD = `(?:(${WORD})(?:\\s?[-–—]\\s?|\\s(?:до|или|to|or)\\s))?`;

export function figurePattern(unit: string): RegExp {
    return new RegExp(`${B}(?:${LOW_WORD}${WORDS}|${RANGE})\\s?-?\\s?(${unit})\\.?${E}`, 'giu');
}

/** Unit pattern, its kind, and its size in the kind's base unit (ml, g, hours). */
export type Unit = readonly [pattern: string, kind: Kind, size: number];
/** Several units read in ONE pass: thirty passes over every sentence is what made a long passage slow. */
export interface UnitSet {
    figures: RegExp;
    /** A unit and the word right before it, for `unreadFigures`. */
    afterWord: RegExp;
    of(unit: string): Unit;
}
export function unitSet(units: readonly Unit[]): UnitSet {
    const any = units.map(([u]) => u).join('|');
    const whole = units.map((unit) => ({ unit, re: new RegExp(`^(?:${unit[0]})$`, 'iu') }));
    return {
        figures: figurePattern(any),
        afterWord: new RegExp(`${B}(\\p{L}+)[\\s-](${any})${E}`, 'giu'),
        of: (text) => whole.find(({ re }) => re.test(text))!.unit,
    };
}

export function readNumber(text: string): number {
    return FRACTIONS[text] ?? Number(text.replace(',', '.'));
}

/**
 * «Двайсет и един» → 21, «сто и петдесет» → 150, "twenty-one" → 21. Hundreds,
 * then tens, then units, each smaller than what it is added to; anything else
 * («две хиляди») is not read.
 */
export function readWords(text: string): number | null {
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

export interface Match {
    amounts: Array<number | null>;
    raw: string;
    /** The unit as written. */
    unit: string;
    rest: string;
    start: number;
}

export function matches(sentence: string, re: RegExp): Match[] {
    const out: Match[] = [];
    for (const m of sentence.matchAll(re)) {
        const [raw, low, words, first, second, unit] = m;
        const rest = sentence.slice(m.index + raw.length);
        if (words) {
            // "twenty-one days" is one number, «два-три дни» is two.
            const joined = low && raw.startsWith(`${low}-${words}`) ? readWords(`${low}-${words}`) : null;
            out.push({ amounts: joined !== null ? [joined] : [low, words].filter(Boolean).map(readWords), raw, unit, rest, start: m.index });
        }
        else out.push({ amounts: [first, second].filter(Boolean).map(readNumber), raw, unit, rest, start: m.index });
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
export function unreadFigures(sentence: string, units: UnitSet): Array<Figure & { start: number }> {
    const left = sentence.replace(units.figures, (m) => '·'.repeat(m.length));
    return [...left.matchAll(units.afterWord)]
        .filter((m) => !NOT_A_NUMBER.test(m[1]))
        .map((m) => ({ kind: units.of(m[2])[1], amount: null, basis: null, rate: null, raw: m[0].toLowerCase(), start: m.index }));
}

/** «14 календарни дни», "7 full days". */
const DAY_KIND = '(?:(?:календарн|работн|пълн|цел|calendar|working|full|clear)\\p{L}*\\s)?';
const TIMES: readonly Unit[] = [
    [`${DAY_KIND}(?:час(?:а|ов\\p{L}*)?|hours?)|ч|hrs?|h`, 'time', 1],
    [`${DAY_KIND}(?:дни|дена|ден|days?)|дневен|дневн\\p{L}*|денонощи\\p{L}*`, 'time', 24],
    ['седмиц\\p{L}*|weeks?', 'time', 24 * 7],
    ['fortnights?', 'time', 24 * 14],
    ['месец\\p{L}*|months?', 'time', 24 * 30],
];
export const TIME_UNIT = TIMES.map(([u]) => u).join('|');
export const TIME_UNITS = unitSet(TIMES);

/** The words right before a place: a pattern that ends there need not read the whole sentence for each figure in it. */
export const justBefore = (text: string, at: number) => text.slice(Math.max(0, at - 150), at);

/** A sentence with none of these holds no figure, and most have none. */
const NUMBER_CUE = new RegExp(`[\\d½¼¾⅓]|${B}${WORD}`, 'iu');
export const hasNumber = (text: string) => NUMBER_CUE.test(text);

export const same = (a: number | null | undefined, b: number | null | undefined) =>
    a != null && b != null && Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));
