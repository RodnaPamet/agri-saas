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
 *     mass unit, with what it is per — an area, or a volume of water;
 *   - a solution's strength in per cent;
 *   - lengths of time, the form a waiting or re-entry period takes.
 *
 * Everything else — growth stages, temperatures, moisture, dates, row
 * spacing — is left alone, so an ordinary cited answer is not refused for a
 * number that is not a dose.
 *
 * ## Equal amounts, not equal strings
 *
 * «0,3 л/дка», «300 мл/дка» and "3 l/ha" are one rate, so units and areas are
 * converted before comparing. What an amount is PER must agree: 3 л/ха in the
 * passage does not support 3 л/дка in the answer, which is ten times more. A
 * figure this module cannot read is supported only by the same words in a
 * passage; it is never assumed fine.
 *
 * It does NOT check that the passage's figure is for the same product or crop.
 * Pure: no model, no database.
 */
import {
    AREA,
    B,
    DIGITS,
    E,
    PERCENT_SOLUTION,
    PER_SQUARE_METRE,
    RATE,
    SPRAY_LIQUID,
    WAITING_PERIOD,
    joinThousands,
    splitSentences,
    withoutYieldFigures,
} from './prescriptions';

type Kind = 'volume' | 'mass' | 'time' | 'percent' | 'cap' | 'oz' | 'gal' | 'pint' | 'quart';
/** What an amount is per. `null`: the text does not say. */
type Basis = 'decare' | 'acre' | 'water' | null;

interface Figure {
    kind: Kind;
    /** In ml, g, hours or per cent; `null` when the number could not be read. */
    amount: number | null;
    basis: Basis;
    /** `amount` per one decare, acre or litre of water. */
    rate: number | null;
    /** As written, lower-cased: the only support an unread number can have. */
    raw: string;
}

/** Unit pattern, its kind, and its size in the kind's base unit (ml, g, hours). */
const UNITS: ReadonlyArray<readonly [string, Kind, number]> = [
    ['мл|милилитр\\p{L}*|милилитър|см3|см³|куб\\.?\\s?см|ml|millilit\\p{L}*|cm3|cm³|cc', 'volume', 1],
    ['л|литр\\p{L}*|литър|l|lit(?:er|re)s?', 'volume', 1000],
    ['мг|mg', 'mass', 0.001],
    ['г|гр|грам\\p{L}*|g|grams?', 'mass', 1],
    ['кг|килограм\\p{L}*|kg|kilograms?', 'mass', 1000],
    ['капач\\p{L}*|capfuls?', 'cap', 1],
    ['fl\\.?\\s?oz|oz|ounces?', 'oz', 1],
    ['gal(?:lons?)?', 'gal', 1],
    ['pints?', 'pint', 1],
    ['quarts?', 'quart', 1],
];
/** Tonnes are a dose only per area (manure, lime); a bare «3 тона» is a load. */
const TONNE = 'т|тон\\p{L}*|t|tonnes?|tons?';
const TIMES: ReadonlyArray<readonly [string, Kind, number]> = [
    ['час(?:а|ов\\p{L}*)?|ч|hours?|hrs?|h', 'time', 1],
    ['дни|дена|ден|дн(?:ев(?:ен|н\\p{L}*))|days?', 'time', 24],
    ['седмиц\\p{L}*|weeks?', 'time', 24 * 7],
    ['месец\\p{L}*|months?', 'time', 24 * 30],
];

const FRACTIONS: Readonly<Record<string, number>> = { '½': 0.5, '¼': 0.25, '¾': 0.75, '⅓': 1 / 3 };
const NUMBER_WORDS: Readonly<Record<string, number>> = {
    един: 1, една: 1, едно: 1, два: 2, две: 2, три: 3, четири: 4, пет: 5, шест: 6, седем: 7, осем: 8, девет: 9,
    десет: 10, дванадесет: 12, четиринадесет: 14, петнадесет: 15, двадесет: 20, тридесет: 30, петдесет: 50,
    сто: 100, двеста: 200, триста: 300, четиристотин: 400, петстотин: 500, половин: 0.5,
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12,
    fourteen: 14, fifteen: 15, twenty: 20, thirty: 30, fifty: 50, half: 0.5,
};
/** Number words that only mean something with a neighbour, or say no number. */
const UNREAD_WORDS = 'няколко|стотина|хиляда|хиляди|стотин|хил|hundred|thousand|several';
const WORD = `(?:${Object.keys(NUMBER_WORDS).join('|')}|${UNREAD_WORDS})`;

/** «200», «200-300», «от 200 до 300», «200 или 300», "between 2 and 3". */
const RANGE = `(${DIGITS})(?:(?:\\s?[-–—]\\s?|\\s+(?:до|и|или|to|and|or)\\s+)(${DIGITS}))?`;
/** One or more number words, with or without digits before them: «2 хиляди», "two hundred". */
const WORDS = `((?:(?:${DIGITS}|${WORD})\\s+(?:и\\s+|and\\s+)?){0,3}${WORD})`;

/** «две до три», "two or three": the lower end of a range in words. */
const LOW_WORD = `(?:(${WORD})(?:\\s?[-–—]\\s?|\\s(?:до|или|to|or)\\s))?`;

function figurePattern(unit: string): RegExp {
    return new RegExp(`${B}(?:${LOW_WORD}${WORDS}|${RANGE})\\s?-?\\s?(?:${unit})\\.?${E}`, 'giu');
}
const UNIT_PATTERNS = UNITS.map(([unit, kind, size]) => ({ re: figurePattern(unit), kind, size }));
const TIME_PATTERNS = TIMES.map(([unit, kind, size]) => ({ re: figurePattern(unit), kind, size }));
const TONNE_PATTERN = figurePattern(TONNE);
const YEAR = /^(?:19|20)\d{2}\s?г\.?$/u;

/** «/дка», « на декар», « глифозат на 10 декара» right after an amount. */
const PER_AREA = new RegExp(
    `^(?:\\s+[\\p{L}-]+){0,3}?(?:\\s*\\/\\s*|\\s+(?:на|за|per|a|an|for)\\s+)(?:(${DIGITS})\\s?)?(${AREA})${E}`,
    'iu',
);
const PER_WATER = new RegExp(
    `^(?:\\s+[\\p{L}-]+){0,3}?(?:\\s*\\/\\s*|\\s+(?:на|в|за|per|in|to|for)\\s+)(${DIGITS})?\\s?(?:л|литр\\p{L}*|литър|l|lit(?:er|re)s?)${E}`,
    'iu',
);
const ANY_AREA = new RegExp(`${B}(?:${AREA})${E}`, 'giu');

function readNumber(text: string): number {
    return FRACTIONS[text] ?? Number(text.replace(',', '.'));
}

/** A hectare is ten decares, so both are read per decare. */
function areaOf(word: string): { basis: 'decare' | 'acre'; decares: number } {
    const w = word.toLowerCase();
    if (/^acre/.test(w)) return { basis: 'acre', decares: 1 };
    return { basis: 'decare', decares: /^(?:ха|хек|ha|hect)/.test(w) ? 10 : 1 };
}

/** The one area a sentence speaks of, for «На декар са нужни 300 мл». */
function sentenceArea(sentence: string): { basis: 'decare' | 'acre'; decares: number } | null {
    const seen = new Map<string, { basis: 'decare' | 'acre'; decares: number }>();
    for (const m of sentence.matchAll(ANY_AREA)) {
        const area = areaOf(m[0]);
        seen.set(`${area.basis}:${area.decares}`, area);
    }
    return seen.size === 1 ? [...seen.values()][0] : null;
}

interface Match {
    amounts: Array<number | null>;
    raw: string;
    rest: string;
}

function matches(sentence: string, re: RegExp): Match[] {
    const out: Match[] = [];
    for (const m of sentence.matchAll(re)) {
        const [raw, low, words, first, second] = m;
        const rest = sentence.slice(m.index + raw.length);
        if (words) {
            const amounts = [low, words].filter(Boolean).map((w) => NUMBER_WORDS[w.toLowerCase()] ?? null);
            out.push({ amounts, raw, rest });
        }
        else out.push({ amounts: [first, second].filter(Boolean).map(readNumber), raw, rest });
    }
    return out;
}

/** The doses a sentence states: amounts, and the strength of a solution. */
function doseFigures(sentence: string): Figure[] {
    const out: Figure[] = [];
    const fallback = sentenceArea(sentence);
    const push = (m: Match, kind: Kind, size: number, needsArea: boolean) => {
        if (YEAR.test(m.raw) && !PER_AREA.test(m.rest)) return;
        if (PER_SQUARE_METRE.test(m.rest) && !SPRAY_LIQUID.test(sentence)) return; // rain
        const area = PER_AREA.exec(m.rest);
        const water = area ? null : PER_WATER.exec(m.rest);
        if (needsArea && !area) return;
        let basis: Basis = null;
        let per = 1;
        if (area) {
            const a = areaOf(area[2]);
            basis = a.basis;
            per = a.decares * (area[1] ? readNumber(area[1]) : 1);
        } else if (water) {
            basis = 'water';
            per = water[1] ? readNumber(water[1]) : 1;
        } else if (fallback) {
            basis = fallback.basis;
            per = fallback.decares;
        }
        for (const n of m.amounts) {
            const amount = n === null ? null : n * size;
            out.push({ kind, amount, basis, rate: amount === null ? null : amount / per, raw: m.raw.toLowerCase() });
        }
    };
    for (const { re, kind, size } of UNIT_PATTERNS) for (const m of matches(sentence, re)) push(m, kind, size, false);
    for (const m of matches(sentence, TONNE_PATTERN)) push(m, 'mass', 1_000_000, true);

    // A rate whose number this could not read is a dose all the same.
    if (out.length === 0 && RATE.test(sentence) && new RegExp(`\\d|${B}${WORD}${E}`, 'iu').test(sentence)) {
        out.push({ kind: 'volume', amount: null, basis: null, rate: null, raw: sentence.trim().toLowerCase() });
    }
    const strength = PERCENT_SOLUTION.exec(sentence);
    if (strength) out.push(...percents(strength[0]));
    return out;
}

function percents(text: string): Figure[] {
    return matches(text, figurePattern('%|процент\\p{L}*|per\\s?cent')).flatMap((m) =>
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

function timeFigures(sentence: string): Figure[] {
    const out: Figure[] = [];
    for (const { re, kind, size } of TIME_PATTERNS) {
        for (const m of matches(sentence, re)) {
            for (const n of m.amounts) {
                const amount = n === null ? null : n * size;
                out.push({ kind, amount, basis: null, rate: null, raw: m.raw.toLowerCase() });
            }
        }
    }
    for (const m of sentence.matchAll(BARE_PERIOD)) {
        // A re-entry period is given in hours, a pre-harvest one in days.
        const hours = m[1] && m[1].toLowerCase() !== 'phi' ? 1 : 24;
        out.push({ kind: 'time', amount: Number(m[2]) * hours, basis: null, rate: null, raw: m[0].toLowerCase() });
    }
    return out;
}

const same = (a: number | null, b: number | null) =>
    a !== null && b !== null && Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b));

function supports(source: Figure, claimed: Figure): boolean {
    if (source.kind !== claimed.kind) return false;
    // The answer names no basis: the same amount is enough. It names one: the
    // passage must name the same one, and the rates must be equal.
    if (claimed.basis === null) return same(source.amount, claimed.amount);
    return source.basis === claimed.basis && same(source.rate, claimed.rate);
}

function normalise(text: string): string {
    return joinThousands(text.replace(/\[[\d\s,;–-]+\]/g, ' ').replace(/[ \t\u00a0\u202f]+/g, ' '));
}

/** The 1-based numbers an answer cites, as `[1]`, `[1][2]` or `[1, 2]`. */
export function citedSourceNumbers(answer: string): Set<number> {
    const out = new Set<number>();
    for (const m of answer.matchAll(/\[(\d{1,3}(?:\s*[,;]\s*\d{1,3})*)\]/g)) {
        for (const n of m[1].split(/[,;]/)) out.add(Number(n));
    }
    return out;
}

export interface StatedFigures {
    /** Amounts of product, rates and solution strengths. A yield is not one. */
    doses: number;
    /** Pre-harvest and re-entry periods: a length of time in a sentence about one. */
    waitingPeriods: number;
}

/** What an answer states that a farmer could act on, whatever was asked. */
export function statedFigures(answer: string): StatedFigures {
    let doses = 0;
    let waitingPeriods = 0;
    for (const s of splitSentences(normalise(answer))) {
        doses += doseFigures(withoutYieldFigures(s)).length;
        if (WAITING_PERIOD.test(s)) waitingPeriods += timeFigures(s).length;
    }
    return { doses, waitingPeriods };
}

export type SupportFailure = 'uncited' | 'unsupported-figure';

/**
 * `null` when the answer cites at least one of its sources and every dose and
 * length of time in it is in a cited one; otherwise why not.
 */
export function checkAnswerSupport(answer: string, sources: ReadonlyArray<{ text: string }>): SupportFailure | null {
    const cited = [...citedSourceNumbers(answer)].filter((n) => n >= 1 && n <= sources.length);
    if (cited.length === 0) return 'uncited';

    const passages = cited.map((n) => normalise(sources[n - 1].text));
    const known: Figure[] = passages.flatMap((p) =>
        splitSentences(p).flatMap((s) => [...doseFigures(s), ...timeFigures(s), ...percents(s)]),
    );
    const words = passages.join('\n').toLowerCase();
    for (const s of splitSentences(normalise(answer))) {
        for (const claimed of [...doseFigures(withoutYieldFigures(s)), ...timeFigures(s)]) {
            const ok = claimed.amount === null
                ? words.includes(claimed.raw)
                : known.some((k) => supports(k, claimed));
            if (!ok) return 'unsupported-figure';
        }
    }
    return null;
}
