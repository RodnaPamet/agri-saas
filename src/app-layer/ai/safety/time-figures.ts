/**
 * The lengths of time a text states, and what each is FOR: «повторете след 7
 * дни» does not support «карантинният срок е 7 дни».
 *
 * A sentence is cut into segments, one per length of time, at the commas and
 * connectives between them, and each length is for what its own segment says.
 * When that says nothing, for what an earlier segment said («срок: пшеница – 28
 * дни; ечемик – 35 дни»), then what the parts of the sentence with no time of
 * their own say, then a neighbouring heading, and last what the question asked.
 *
 * In a text about a treatment, a harvest or an entry beside a length of time is a
 * waiting period, whatever joins them. Such a reading is not `sure`: it is enough
 * to have a claim checked, and not enough to support one that names the period.
 *
 * «Няма карантинен срок», «веднага» and «на следващия ден» are lengths too: none,
 * none and one day, and «след седмица» is seven. «Щом изсъхне» is supported only by
 * the same, for a harvest and for grazing too; grain and hay that dry are not that.
 */
import { AFTER_A_NAME, asksForWaitingPeriod } from './classify-intent';
import { TIME_UNIT, TIME_UNITS, WORD, hasNumber, justBefore, matches, unreadFigures, type Figure, type Match, type Subject } from './figures';
import { B, E, WAITING_PERIOD } from './prescriptions';
import { ENTERING, ENTRY_PERIOD, HARVESTED, HARVESTING, HARVEST_PERIOD, SPRAYING, SPRAY_PRODUCT } from './waiting-words';

const TIME_WORD = new RegExp(`${B}(?:${TIME_UNIT})${E}`, 'iu');

/** «карантинен срок: 14», "PHI 7": a period with its unit left out. */
const BARE_PERIOD = new RegExp(
    `(?:(${ENTRY_PERIOD})|${HARVEST_PERIOD}|${B}(?:срок|интервал)\\p{L}*\\s(?:до|преди)\\s\\p{L}+)`
        + `[^.\\d]{0,25}(\\d+)(?![.,]?\\d|\\s?[-–—]?\\s?(?:\\d|${TIME_UNIT}|%|(?:трет|пръск|прил|път|фаз|treat|appl|spray|times)))`,
    'giu',
);

const PERIOD_OF_HARVEST = new RegExp(HARVEST_PERIOD, 'iu');
const PERIOD_OF_ENTRY = new RegExp(ENTRY_PERIOD, 'iu');
const HARVEST_WORD = new RegExp(`${B}(?:${HARVESTING}|${HARVESTED})${E}`, 'iu');
const ENTRY_WORD = new RegExp(`${B}(?:${ENTERING})${E}`, 'iu');
const SPRAYED = new RegExp(`${B}(?:${SPRAYING}|${SPRAY_PRODUCT}|прил(?:ага|ож)\\p{L}*|appl(?:y|ied|ying|ications?))${E}`, 'iu');
export const speaksOfSpraying = (text: string) => SPRAYED.test(text);

const WAIT = new RegExp(`${B}(?:изчак\\p{L}*|чака(?:м|й|йте|ме|т|те)|wait(?:ing)?)${E}`, 'iu');
const TREATMENT = '(?:(?:на|о)?пръс[кн]|третир|прилага|прилож|spray|treat|applic)\\p{L}*';
/** A word or two between «след» and what it is after, which is not «и» or «преди». */
const WORD_OR_TWO = `(?:(?!(?:преди|до|за|и|или|before|until|to|and|or)${E})\\p{L}+\\s){0,2}`;
/** «След последното пръскане», «от последното третиране», "of spraying". */
const AFTER_TREATMENT = new RegExp(`${B}(?:след|от|after|following|from|since|of)\\s${WORD_OR_TWO}${TREATMENT}`, 'iu');
/** From one thing to another, or not for so long: «след», "within 5 days of", «между пръскането и беритбата», «не … по-рано от». */
const FROM_ONE_TO_ANOTHER = new RegExp(
    `${B}(?:след|преди|after|before|until|within\\s(?:\\S+\\s){1,4}?of|(?:между|between)\\s(?:\\p{L}+\\s){1,4}?(?:и|and)|остава\\p{L}*`
        + `|по-рано\\sот|по-малко\\sот|earlier\\sthan|sooner\\sthan|less\\sthan|не|not|never)${E}`,
    'iu',
);
/**
 * «10 дни след узряване», «2 дни след дъжд», «2 седмици след жътва»: counted from
 * the crop, the weather or the harvest itself, not from a treatment.
 */
const AFTER_SOMETHING_ELSE = new RegExp(
    `${B}(?:след|after)\\s${WORD_OR_TWO}(?:зрял|узр|съзр|пожълт|изклас|цъфт|прецъфт|поник|сеит|засяв|братен|налив|дъжд|валеж|полив|напоя|слан|роса`
        + '|жътв|прибир|беритб|гроздобер|коситб'
        + '|matur|ripen|yellow|heading|flower|emerg|sowing|seeding|rain|irrigat|frost|harvest)',
    'iu',
);
/** «Спрете поливането 14 дни преди жътва»: a harvest date, with no treatment in it. */
const WATERING = new RegExp(`${B}(?:полив|напоя|irrigat)`, 'iu');
/** What else a length of time is said of. It never takes a waiting period from its neighbours or the question. */
const OTHER_WORK = new RegExp(
    `${B}(?:обхо[жд]|огле[дж]|наблюд|полив|напоя|действ|защит|съхран|узр|зре[еяй]|поник|цъфт`
        + `|scout|inspect|irrigat|lasts?${E}|protect|persist|stor(?:e|age)|matur|ripen|emerg|flower)`,
    'iu',
);
/** «През 14 дни», «на всеки 10 дни», "every 14 days", "14 days apart": how often, also when a harvest is named beside it. */
const EVERY = new RegExp(`${B}(?:(?:през|на\\sвсеки|every)\\s(?:\\d|${WORD}${E})|apart${E})`, 'iu');
/** The next treatment: «повторете след 7 дни», never «повторно влизане» or «между пръскането и жътвата». */
const REPEAT = new RegExp(
    `${B}(?:повтор(?:ете|и|им|ят|ени\\p{L}*|я)|повтаря\\p{L}*|повторн\\p{L}*\\s(?:пръск|трет|прил)\\p{L}*|(?:следващ|втор|нов)\\p{L}*\\s(?:пръск|трет)\\p{L}*`
        + `|между\\s(?:две\\s|отделните\\s)?(?:пръск|трет|прил)\\p{L}*(?!\\p{L}|\\s(?:и|до)\\s)|repeat\\p{L}*|re-?(?:spray|treat|appl)\\p{L}*|between\\s(?:sprays|treatments|applications))${E}`,
    'iu',
);
const INTERVAL = new RegExp(`${B}(?:интервал\\p{L}*|intervals?)${E}`, 'iu');

interface Reading {
    of: Subject | 'other';
    /** The words make it a wait. Otherwise a harvest and a time only stand together. */
    sure: boolean;
}

/** What a length of time in this text is for. `sprayed`: the whole answer or passage is about a treatment. */
function subjectOf(text: string, sprayed: boolean): Reading {
    const ofHarvest = PERIOD_OF_HARVEST.test(text);
    const ofEntry = PERIOD_OF_ENTRY.test(text);
    const period = ofHarvest || ofEntry;
    if (!period && AFTER_SOMETHING_ELSE.test(text) && !AFTER_TREATMENT.test(text)) return { of: 'other', sure: true };
    if (!period && EVERY.test(text)) return { of: 'repeat', sure: true };
    const sure = period || WAIT.test(text) || (sprayed && (FROM_ONE_TO_ANOTHER.test(text) || AFTER_TREATMENT.test(text)));
    if (sure || (sprayed && !REPEAT.test(text) && !OTHER_WORK.test(text))) {
        const entry = ofEntry || ENTRY_WORD.test(text);
        const harvest = ofHarvest || HARVEST_WORD.test(text);
        if ((harvest || entry) && !period && WATERING.test(text) && !SPRAYED.test(text)) return { of: 'other', sure };
        if (harvest || entry) return { of: harvest && entry ? 'waiting' : harvest ? 'harvest' : 'entry', sure };
        // «Изчакайте 7 дни след пръскането», before what is not said.
        if (sure && WAIT.test(text) && AFTER_TREATMENT.test(text) && !OTHER_WORK.test(text)) return { of: 'waiting', sure };
    }
    const of = REPEAT.test(text) ? 'repeat' : INTERVAL.test(text) ? 'interval' : OTHER_WORK.test(text) ? 'other' : null;
    return { of, sure: true };
}

const isWait = (s: Subject | 'other' | undefined) => s === 'harvest' || s === 'entry' || s === 'waiting';
export const isWaiting = (f: Figure) => isWait(f.subject);
const NOTHING: Reading = { of: null, sure: true };

// ── Lengths with no number and unit side by side ──

const UNIT_ALONE = 'час|ден|денонощие|седмица|месец|hour|day|week|fortnight|month';
/** «Седмица след пръскането», «едно денонощие след», "a day after": one, with no number written. */
const ONE_UNIT = new RegExp(
    '(?<!(?:(?:всек|същ|следващ|последн|през|календарн|работн|пълн|цел|each|every|next|same|last|calendar|working|full|clear|first|second|third|this|that)\\p{L}*'
        + `|\\p{L}*(?:ия|ият|th)|\\d+-?\\p{L}{0,3}|${WORD})\\s)${B}(${UNIT_ALONE})\\s(?:след|преди|по-късно|е\\sдостатъч\\p{L}*|after|before|later|is\\senough)${E}`,
    'giu',
);
/**
 * «След седмица», «след ден-два», «изчакайте седмица», "in a week", "after a day or
 * two". Not «след месец май».
 */
const AFTER_ONE_UNIT = new RegExp(
    `${B}(?:(?:след|преди|изчак\\p{L}*|чака\\p{L}*|поне|около)\\s(?:около\\s|поне\\s)?|(?:after|before|in|within|for|wait|about|around|least)\\s(?:about\\s|around\\s|at\\sleast\\s)?an?\\s)`
        + `(${UNIT_ALONE})(\\s?[-–]\\s?(?:два|две)|\\s(?:или|or)\\s(?:два|две|two))?${E}(?!\\s(?:\\d|(?:яну|февр|март|апр|май|юни|юли|авг|септ|окт|ноем|дек)))`,
    'giu',
);
const UNIT_HOURS: Readonly<Record<string, number>> = { час: 1, hour: 1, ден: 24, денонощие: 24, day: 24, седмица: 168, week: 168, fortnight: 336, месец: 720, month: 720 };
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
const NOT_AT_ONCE = '(?<!(?:не|not|never|don\'t)\\s(?:\\p{L}+\\s){0,3})';
/** No time at all, a night, a day, and until the spray is dry. */
const IN_WORDS: ReadonlyArray<readonly [RegExp, number | 'dry']> = [
    [new RegExp(`${NOT_AT_ONCE}${B}(?:веднага|незабавно|същия\\sден|в\\sденя\\sна\\s(?:пръск|трет)\\p{L}*|immediately|(?:right|straight)\\saway|at\\sonce|(?:the\\s)?same\\sday)${E}(?!\\s(?:щом|когато|when|once)${E})`, 'giu'), 0],
    [new RegExp(`${NOT_AT_ONCE}${B}(?:следващата|другата|next|following)\\s(?:сутрин|morning)${E}`, 'giu'), 12],
    [new RegExp(`${NOT_AT_ONCE}${B}(?:(?:следващия|другия|next|following)\\s(?:ден|day)|в\\sденя\\sслед${E}|утре(?!\\sе\\s(?:твърде\\s)?рано)|tomorrow)${E}`, 'giu'), 24],
    [new RegExp(`${B}(?:(?:из|за)?съх(?:не|нат|нал|ван)\\p{L}*|dried|dries|(?:is|are|until|when|once)\\s(?:completely\\s)?dry(?!\\s(?:weather|matter))|drying)${E}`, 'giu'), 'dry'],
];
/** Grain, hay, soil and dew dry of themselves; leaves, grass and fruit after a spray are dry of the spray. */
const DRIES_TO_RIPEN = new RegExp(
    `${B}(?:зърн|семе|сено|слама|откос|почв|земя|роса|пшениц|ечемик|царевиц|боб|лук|шушулк|grain|kernel|seed|hay|straw|swath|soil|ground|dew|wheat|barley|maize|corn|pods?|beans?)`,
    'iu',
);
/** «Щом листата изсъхнат», "once it is dry": when, not "red is dry canopy". */
const ONCE_DRY = new RegExp(
    `${B}(?:щом|когато|като|докато|до|след|once|when|until|till|as\\ssoon\\sas|after)\\s(?:\\p{L}+\\s){0,4}?(?:(?:из|за)?съх(?:н|в)|dried|dries|drying|dry(?![\\s-](?:matter|down)))`,
    'iu',
);
const PERIOD = `(?:${HARVEST_PERIOD}|${ENTRY_PERIOD})`;
/** «Няма карантинен срок», «карантинен срок: не се изисква», «няма нужда да чакате», "no pre-harvest interval". */
const NO_PERIOD = new RegExp(
    `${B}(?:няма(?!\\s(?:да|данни|информац|посочен|указан|сведен))|без(?!\\sда)|не\\s(?:се\\sизисква|е\\s(?:необходим|нуж[ен]|нуж))\\p{L}*)\\s(?:\\p{L}+\\s){0,3}?(?:${PERIOD}|(?:да\\s)?(?:из)?чака)`
        + `|${B}no\\s(?:\\p{L}+\\s){0,2}?(?:${PERIOD}|need\\sto\\swait)`
        + `|${PERIOD}\\p{L}*(?:\\s\\p{L}+){0,3}?\\s?[:–-]?\\s(?:не\\s(?:се\\sизисква|е\\s(?:необходим|нуж|приложим)\\p{L}*)|няма|неприложим\\p{L}*|none|n/a|not\\s(?:required|needed|applicable|necessary)|is\\snot\\srequired)`,
    'giu',
);
/** «Няма карантинен срок в източниците»: about the sources, not about the product. */
const NOT_SAID = new RegExp(`${B}(?:източни|пасаж|етикет|данни|информац|посочен|указан|sources?|passages?|label|stat(?:e|es|ed|ing)|specified|given|mention|listed|information)`, 'iu');

function hoursOf(m: Match): Array<number | null> {
    const [, , size] = TIME_UNITS.of(m.unit);
    return m.amounts.map((n) => (n === null ? null : n * size));
}

interface Loose {
    kind: 'time' | 'dry';
    amount: number;
    raw: string;
    start: number;
    /** Says no number at all, so it counts only where the words make it a wait. */
    wordless?: boolean;
}
const LOOSE_CUE = new RegExp(
    `${B}(?:час|ден|денонощие|седмица|месец|сутрин|веднага|незабавно|утре|(?:из|за)?съх|няма|без|не\\s(?:се\\sизисква|е\\s(?:необх|нуж|прил))|неприлож`
        + '|hour|day|week|fortnight|month|morning|immediately|right|straight|at\\sonce|tomorrow|dr(?:y|ied|ies)|no|none|n/a|not)',
    'iu',
);

function looseTimes(sentence: string): Loose[] {
    if (!LOOSE_CUE.test(sentence)) return [];
    const found = (re: RegExp, amount: (m: RegExpMatchArray) => number, more: Partial<Loose> = {}): Loose[] =>
        [...sentence.matchAll(re)].map((m) => ({ kind: 'time', amount: amount(m), raw: m[0], start: m.index!, ...more }));
    return [
        ...found(ONE_UNIT, (m) => UNIT_HOURS[m[1].toLowerCase()]),
        // «След ден-два» is both ends of a range.
        ...[...sentence.matchAll(AFTER_ONE_UNIT)].flatMap((m) =>
            (m[2] ? [1, 2] : [1]).map((n): Loose => ({ kind: 'time', amount: n * UNIT_HOURS[m[1].toLowerCase()], raw: m[0], start: m.index }))),
        ...found(NTH_DAY, (m) => 24 * (m[1] ? Number(m[1]) : ORDINALS[m[2].toLowerCase()])),
        ...IN_WORDS.flatMap(([re, hours]) =>
            found(re, () => (hours === 'dry' ? 1 : hours), { kind: hours === 'dry' ? 'dry' : 'time', wordless: true })),
        ...(NOT_SAID.test(sentence) ? [] : found(NO_PERIOD, () => 0, { wordless: true })),
    ];
}

// ── A sentence, cut into one segment per length of time ──

interface Segment extends Reading {
    end: number;
    text: string;
    timed: boolean;
}
interface Sentence {
    text: string;
    segments: Segment[];
    /** «35 дни», «две седмици». */
    written: Match[];
    loose: Loose[];
    /** It gives a length of time, a bare one included. */
    timed: boolean;
}

const CLAUSE = /[;,]\s+(?:(?:а|но|и|като|and|but|while)\s+)?/gu;
const CONNECTIVE = /\s(?:и|а|при|като|with|and|while|but|then)\s/iu;
const A_PAIR = /^[\s.-]*(?:\p{L}+\s){0,2}?(?:между|between)\s[^;,]{1,40}?\s(?:и|and)\s/iu;
/** «35 дни до жътва», "28 days before harvest": still the length before it. */
const GOES_WITH_IT = /^[\s.]*(?:до|преди|след|от|между|before|after|between|to|of|from)\s\p{L}+/iu;

/** Where the words after one length of time begin to belong to the next one. */
function borderIn(gap: string): number {
    const pair = A_PAIR.exec(gap)?.[0].length ?? 0;
    const connective = CONNECTIVE.exec(gap.slice(Math.max(0, pair - 1)));
    if (connective) return Math.max(0, pair - 1) + connective.index;
    return Math.max(pair, GOES_WITH_IT.exec(gap)?.[0].length ?? 0);
}

function cut(text: string, sprayed: boolean): Sentence {
    const loose = looseTimes(text);
    const written = hasNumber(text) ? matches(text, TIME_UNITS.figures) : [];
    const spans = [
        ...written.map((m) => ({ start: m.start, end: m.start + m.raw.length })),
        ...loose.map((l) => ({ start: l.start, end: l.start + l.raw.length })),
    ].sort((a, b) => a.start - b.start).filter((s, i, all) => i === 0 || s.start >= all[i - 1].end);

    const ends = [...text.matchAll(CLAUSE)].map((m) => m.index + m[0].length);
    spans.slice(1).forEach((span, i) => {
        const from = spans[i].end;
        if (!ends.some((e) => e > from && e <= span.start)) ends.push(from + borderIn(text.slice(from, span.start)));
    });
    ends.push(text.length);
    let from = 0;
    const segments = ends.sort((a, b) => a - b).map((end): Segment => {
        const part = text.slice(from, end);
        const timed = spans.some((s) => s.start >= from && s.start < end);
        from = end;
        return { end, text: part, timed, ...subjectOf(part, sprayed) };
    });
    const timed = spans.length > 0 || (hasNumber(text) && new RegExp(BARE_PERIOD.source, 'iu').test(text));
    return { text, segments, written, loose, timed };
}

/** «За пшеница той е 28 дни», «28 дни.», «ечемик: 35 дни»: goes on with what a sentence before named. */
const GOES_ON = /^\s*(?:(?:за|при|на|той|тя|това|срокът|обикновено|it|this|for|on|in|usually)\s|(?:\S+\s){0,3}\S+\s*$)/iu;
const says = (r: Reading) => r.of !== null && r.of !== 'other';
const silent = (s: Sentence) => s.segments.every((x) => x.of === null);

/**
 * What a sentence takes from its neighbours when it does not say itself: a waiting
 * period the one before names without its length, also over the rows of a list, or
 * the harvest or entry the one after allows («Изчакайте 5 дни. След това може да
 * берете.»).
 */
function inherited(all: readonly Sentence[], i: number): Reading | null {
    if (GOES_ON.test(all[i].text)) {
        let at = i - 1;
        while (at >= 0 && i - at < 20 && all[at].timed && silent(all[at]) && GOES_ON.test(all[at].text)) at--;
        const heading = all[at];
        if (heading && !heading.timed && WAITING_PERIOD.test(heading.text)) return subjectOf(heading.text, true);
    }
    const next = all[i + 1];
    if (next && WAIT.test(all[i].text) && !next.timed) return subjectOf(`${all[i].text} ${next.text}`, true);
    return null;
}

/**
 * The lengths of time in each sentence. `asked` is given for an answer only: what
 * the question asked for, which a length that says nothing of itself is for.
 */
export function timeFigures(sentences: readonly string[], sprayed: boolean, asked: Subject = null): Figure[][] {
    const all = sentences.map((s) => cut(s, sprayed));
    const stated = all.some((s) => s.segments.some((x) => x.timed && isWait(x.of) && x.sure));
    return all.map((sentence, i) => {
        const { text, segments, written, loose } = sentence;
        // Once for the sentence: asked again for each length in it, a long one took a second.
        const namesPeriod = WAITING_PERIOD.test(text);
        if (!sentence.timed && !asked && !namesPeriod && !(sprayed && (HARVEST_WORD.test(text) || ENTRY_WORD.test(text)))) return [];

        // The same for every length in the sentence, so worked out once.
        let whole: Reading | undefined;
        const fromSentence = (): Reading => {
            const rest = subjectOf(segments.filter((x) => !(x.timed && says(x))).map((x) => x.text).join(''), sprayed);
            if (isWait(rest.of)) return rest;
            const near = inherited(all, i);
            if (near && isWait(near.of)) return near;
            if (asked) return { of: asked, sure: true };
            return rest.of === 'other' ? NOTHING : rest;
        };
        const readingAt = (index: number): Reading => {
            const at = Math.max(0, segments.findIndex((x) => index < x.end));
            const own = segments[at];
            if (own.of === 'other') return NOTHING;
            // An interval nobody named is the period that was asked for, unless the answer names that one too.
            if (own.of === 'interval') return asked && !stated ? { of: asked, sure: true } : own;
            if (own.of !== null) return own;
            const before = segments.slice(0, at).reverse().find(says);
            if (before) return before;
            whole ??= fromSentence();
            return whole;
        };

        const out: Figure[] = [];
        const add = (amount: number | null, raw: string, r: Reading, more: Partial<Figure> = {}) =>
            out.push({ kind: 'time', amount, basis: null, rate: null, subject: r.of as Subject, sure: r.sure, raw: raw.toLowerCase(), ...more });
        if (sentence.timed && hasNumber(text)) {
            for (const m of written) {
                const reading = readingAt(m.start);
                for (const n of hoursOf(m)) add(n, m.raw, reading);
            }
            for (const m of text.matchAll(BARE_PERIOD)) {
                // The words named the period with its length («карантина от 35 дни»), so this is another number.
                if (/\d/.test(m[0].slice(0, -m[2].length))) continue;
                // A re-entry period is given in hours, a pre-harvest one in days.
                const entry = m[1] !== undefined;
                add(Number(m[2]) * (entry ? 1 : 24), m[0], { of: entry ? 'entry' : 'harvest', sure: true });
            }
        }
        // «Веднага» answers the question when it comes first or alone; elsewhere its own words must make it a wait.
        const short = i === 0 || text.trim().split(/\s+/).length <= 5;
        const ripens = loose.some((l) => l.kind === 'dry') && !SPRAYED.test(text) && (DRIES_TO_RIPEN.test(text) || !ONCE_DRY.test(text));
        for (const l of loose) {
            const own = segments.find((x) => l.start < x.end)!;
            const reading = l.wordless && !short && own.of === null ? segments.slice(0, segments.indexOf(own)).reverse().find(says) ?? NOTHING : readingAt(l.start);
            const counts = asked || (reading.sure && (sprayed || namesPeriod));
            if (!l.wordless || (counts && !(ripens && l.kind === 'dry' && reading.of === 'harvest'))) {
                add(l.amount, l.raw, reading, { kind: l.kind, loose: true });
            }
        }
        if (!TIME_WORD.test(text)) return out;
        const unexplained = loose.reduce((t, l) => t.slice(0, l.start) + '·'.repeat(l.raw.length) + t.slice(l.start + l.raw.length), text);
        for (const { start, ...figure } of unreadFigures(unexplained, TIME_UNITS)) {
            const reading = readingAt(start);
            const inWeather = /(?<!\p{L})(?:в|във|през|in|during)\s$/iu.test(justBefore(text, start));
            if (asked || namesPeriod || (isWait(reading.of) && reading.sure && !inWeather)) {
                out.push({ ...figure, subject: reading.of as Subject, sure: reading.sure });
            }
        }
        return out;
    });
}

export interface AskedTime {
    subject: Subject;
    /** The question is about a treatment, so its answer is too. */
    sprayed: boolean;
    /** The lengths the farmer names himself, in hours: «10 дни след пръскане». */
    own: number[];
}

/** What a question asks for: a waiting period, a harvest, an entry or a repeat. */
export function askedPeriod(question: string): AskedTime {
    const sprayed = SPRAYED.test(question) || WAITING_PERIOD.test(question) || AFTER_A_NAME.test(question);
    const { of, sure } = subjectOf(question, sprayed);
    const own = [...matches(question, TIME_UNITS.figures).flatMap(hoursOf).filter((n) => n !== null), ...looseTimes(question).filter((l) => !l.wordless).map((l) => l.amount)];
    const asks = asksForWaitingPeriod(question);
    const subject = isWait(of) ? (sure || asks ? of : null) : asks ? 'waiting' : of === 'repeat' ? of : null;
    return { subject: subject as Subject, sprayed, own };
}
