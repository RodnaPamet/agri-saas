/**
 * Is every amount and waiting period in an answer written in a passage the
 * answer cites? (Owner decision 2026-12-24: dose answers are checked against
 * the cited passages.)
 *
 * The model is told to answer only from its sources, and nothing checked that
 * it did: an invented «900 мл/дка» was shown above a list of real sources and
 * read as sourced. This is the check, in code, with no second model call.
 *
 * ## How it is laid out
 *
 *   - `label-text.ts` turns a label, a table or an answer into plain sentences;
 *   - `dose-figures.ts` reads amounts with what they are per, strengths,
 *     dilutions and how many treatments;
 *   - `time-figures.ts` reads lengths of time with what they are for;
 *   - this file reads both sides with the same functions and compares VALUES.
 *
 * Growth stages, temperatures, moisture, dates and row spacing are left alone,
 * so an ordinary cited answer is not refused for a number that is not a dose.
 *
 * ## What must agree
 *
 *   - **The rate, not the string.** «0,3 л/дка», «300 мл/дка» and "3 l/ha" are
 *     one. 3 л/ха does not support 3 л/дка, which is ten times more.
 *   - **What it is of.** Water or spray mix never supports a dose of product.
 *   - **What a time is for.** The respray interval is not the waiting period.
 *   - **Both ends of a range.** 40 from «40-50» and 120 from «100-120» do not
 *     make «40–120», unless the answer says what it depends on.
 *   - A figure that cannot be read is supported only by the same words.
 *
 * ## The farmer's own number
 *
 * «Не, 10 дни не са достатъчни. Срокът е 35 дни.» repeats the ten from the
 * question. That is let through beside a supported waiting period, when the answer
 * does not say yes to a time shorter than it.
 *
 * ## Limits
 *
 * A dose in a unit that is not listed («две кофи») is not seen. A bare number
 * («Дозата е 600», «7.») is seen only when the question names the unit («колко мл»,
 * «колко дни») or asks how many treatments. A total is read for the area the farmer
 * named; with none it is refused, and so is the sum of two rates. A dose worked out
 * from a rate and a spray volume («200 мл в 10 л» from «300 мл/дка с 15 л»), or from
 * a strength («2 мл на литър» from «0,2 %»), is refused, right or wrong. A range
 * over two figures that a passage gives one by one is accepted. «1.500 л» is read as
 * a litre and a half. A harvest and a time in an answer that has nothing to do with
 * a treatment, to a question that has not either, is not read as a waiting period. A
 * wait in years, by the calendar or the clock («на 4 юни», «след уикенда»,
 * «вечерта»), or with no time in it («Да.», «Не, няма нужда», «Да, след измиване»),
 * is not seen. Going in is a list of verbs (`ENTERING`), so another verb is not
 * seen. Per cents of something else are a fixed list (`NOT_A_STRENGTH`), so an
 * unforeseen one is taken for a strength. And it does NOT check that the passage's
 * figure is for the same product or crop.
 *
 * Pure: no model, no database.
 */
import { RATE, VOLUME_OR_MASS, AREA, B, E, DIGITS, WAITING_PERIOD, withoutYieldFigures } from './prescriptions';
import { classifyAdvisoryIntent } from './classify-intent';
import { askedAmount, doseFigures, linkedPer, type Asked, type Per } from './dose-figures';
import { WORD, same, type Figure } from './figures';
import { normalise, sentencesOf } from './label-text';
import { askedPeriod, isWaiting, speaksOfSpraying, timeFigures, type AskedTime } from './time-figures';

function supports(source: Figure, claimed: Figure): boolean {
    if (source.kind !== claimed.kind) return false;
    if (claimed.kind === 'raise') return true;
    if (claimed.kind === 'time' || claimed.kind === 'dry') return same(source.amount, claimed.amount) && sameSubject(source, claimed);
    if ((source.water && !claimed.water) || (source.ofSomething && !claimed.ofSomething)) return false;
    if (claimed.total && source.basis === claimed.total.basis && same(source.rate, claimed.total.rate)) return true;
    // The answer names no basis: the same amount is enough, unless the passage
    // counts one («300 мл на 10 декара») that the answer left out. It names one:
    // the passage must name the same one, and the rates must be equal.
    if (claimed.basis === null) return !source.counted && same(source.amount, claimed.amount);
    return source.basis === claimed.basis && same(source.rate, claimed.rate);
}

function sameSubject(source: Figure, claimed: Figure): boolean {
    if (claimed.subject === 'repeat' || claimed.subject === 'interval') return !isWaiting(source);
    if (!isWaiting(claimed)) return true;
    if (!isWaiting(source) || (claimed.sure && !source.sure)) return false;
    return source.subject === claimed.subject || source.subject === 'waiting' || claimed.subject === 'waiting';
}

/** «Според плевела», "depending on the weed": a span over several rows, said to be one. */
const DEPENDS = /(?<!\p{L})(?:според|в\sзависимост|зависи|depend\p{L}*|according)/iu;

/** Low and high taken from two different ranges, which no passage puts together. */
function joinsTwoRanges(low: readonly Figure[], high: readonly Figure[]): boolean {
    return low.every((l) => l.range) && high.every((h) => h.range) && !low.some((l) => high.some((h) => h.range === l.range));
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
    /** Amounts of product, rates, strengths, dilutions and how many treatments. A yield is not one. */
    doses: number;
    /** Pre-harvest and re-entry periods, whatever they are called. */
    waitingPeriods: number;
}

interface Claims {
    sentences: Array<{ text: string; doses: Figure[]; times: Figure[] }>;
    asked: AskedTime;
    stated: StatedFigures;
}

const ASKED_UNIT = new RegExp(`(?<!\\d\\s?)${B}((?:${VOLUME_OR_MASS})(?:\\s?\\/\\s?(?:${AREA})|\\s(?:на|per)\\s(?:${AREA}))?)${E}`, 'iu');
/** Not a growth stage («BBCH 30–32», «восъчна зрялост (87)»), a page, a name («Sentinel-2») or half a number. */
const NOT_BARE = '(?<!(?:фаза|BBCH|stage|стр|№|[\\d.,/(]|\\p{L}-|\\d\\s?[-–—]|\\d\\s(?:до|и|to|and))\\s?)(?!0\\d)';
const BARE_NUMBER = new RegExp(
    `${NOT_BARE}${B}(${DIGITS}(?:\\s?[-–—]\\s?${DIGITS}|\\s(?:до|и|to|and)\\s${DIGITS})?)`
        + '(?=\\s?(?:[.,;!)]?\\s*$|[.;!)])|\\s(?:(?:във?|при)\\s)?(?:фаза|BBCH)|\\sat\\s(?:stage|BBCH))',
    'giu',
);
const NAMES_A_DOSE = new RegExp(`${B}(?:доз|норм|dose|rate)`, 'iu');

/** «Колко мл», «колко дни», "how many days", «колко процента»: the unit is asked for by name. */
const HOW_MANY = new RegExp(`${B}(?:колко|how\\s(?:many|much))\\s(?:(дни|дена|часа|часове|седмици|days|hours|weeks)|(%|процент\\p{L}*|per\\s?cent)|(?:${VOLUME_OR_MASS}))${E}`, 'iu');

/** The unit a bare number in the answer has. Kilograms of yield are asked for as well, so an amount needs a dose question. */
function askedUnit(question: string, dose: Asked): string | undefined {
    if (dose.treatments) return 'пъти';
    const [asked, time, percent] = HOW_MANY.exec(question) ?? [];
    if (time) return time;
    if (percent) return '%';
    const aboutADose = NAMES_A_DOSE.test(question) || RATE.test(question) || (asked && classifyAdvisoryIntent(question) === 'dosage');
    return aboutADose ? ASKED_UNIT.exec(question)?.[1] : undefined;
}

/** «Четири.», «до шест», "up to six": the whole sentence is one number in words. */
const ONLY_A_WORD = new RegExp(`^(\\s*(?:(?:около|до|поне|най-много|максимум|само|about|only|up\\sto|at\\s(?:most|least))\\s)*${WORD}(?:\\s(?:или|до|or|to)\\s${WORD})?)(?=\\s*[.!]?\\s*$)`, 'iu');

/** «600.» to «Каква е дозата в мл/дка?»: the unit is the question's. */
function inAskedUnit(sentence: string, unit: string | undefined): string {
    if (!unit || (sentence.trim().split(/\s+/).length > 6 && !NAMES_A_DOSE.test(sentence))) return sentence;
    return sentence.replace(BARE_NUMBER, `$1 ${unit}`).replace(ONLY_A_WORD, `$1 ${unit}`);
}

/** The figures of an answer to `question`, sentence by sentence. */
function claims(answer: string, question: string): Claims {
    const about = normalise(question);
    const askedDose = askedAmount(about);
    const asked = askedPeriod(about);
    const unit = askedUnit(about, askedDose);
    const text = normalise(answer);
    const sentences = sentencesOf(text).map((s) => inAskedUnit(s, unit));
    const times = timeFigures(sentences, asked.sprayed || speaksOfSpraying(text), asked.subject);

    let before: Per | null = askedDose.per;
    const stated = { doses: 0, waitingPeriods: 0 };
    const read = sentences.map((s, i) => {
        const doses = doseFigures(withoutYieldFigures(s), { asked: askedDose, before });
        before = linkedPer(s) ?? before;
        const said = times[i].filter((f) => !f.loose || isWaiting(f));
        stated.doses += doses.length;
        stated.waitingPeriods += WAITING_PERIOD.test(s) ? said.length : said.filter(isWaiting).length;
        return { text: s, doses, times: said };
    });
    return { sentences: read, asked, stated };
}

/** What an answer states that a farmer could act on, whatever was asked. */
export const statedFigures = (answer: string, question = ''): StatedFigures => claims(answer, question).stated;

export type SupportFailure = 'uncited' | 'unsupported-figure';

const YES = /^[^\p{L}\p{N}]*(?:да|yes)(?!\p{L})/iu;
const NO = /^[^\p{L}\p{N}]*(?:не|no)(?!\p{L})/iu;
const NOT_ENOUGH = /(?<!\p{L})(?:не\s(?:е|са)\s(?:достатъчн|мина)|недостатъчн|not\senough|too\s(?:soon|early|few)|твърде|рано\sе|not\syet)/iu;
const THE_REST = /(?<!\p{L})(?:още|остава\p{L}*|another|more|further)(?!\p{L})/iu;

/**
 * The farmer's own number of days, or what is left of the period after it, beside
 * a supported period. Never when the answer says yes to too few.
 */
function isFarmersOwn(claimed: Figure, sentence: string, { asked, sentences }: Claims, supported: readonly Figure[]): boolean {
    if (claimed.kind !== 'time' || claimed.amount === null) return false;
    const { amount } = claimed;
    return supported.some((period) => {
        if (period.amount === null || !isWaiting(period)) return false;
        const enough = (own: number) => own >= period.amount!;
        const said = sentences[0].text;
        const agrees = (own: number) => (enough(own) ? !NO.test(said) : !YES.test(said) && (NO.test(said) || NOT_ENOUGH.test(sentence)));
        return asked.own.some((own) =>
            agrees(own) && (same(own, amount) || (!enough(own) && same(period.amount! - own, amount) && THE_REST.test(sentence))));
    });
}

export interface CheckedAnswer {
    stated: StatedFigures;
    /**
     * `null` when the answer cites at least one of its sources and every dose and
     * length of time in it is in a cited one; otherwise why not.
     */
    failure: SupportFailure | null;
}

/**
 * Both questions about an answer at once, each text read once. A passage's times
 * are read as if it spoke of a treatment, because a label's row («Harvest: 28 days
 * after») often does not say so.
 */
export function checkAnswer(answer: string, sources: ReadonlyArray<{ text: string }>, question = ''): CheckedAnswer {
    const read = claims(answer, question);
    const { stated, sentences } = read;
    const result = (failure: SupportFailure | null) => ({ stated, failure });
    const cited = [...citedSourceNumbers(answer, sources.length)];
    if (cited.length === 0) return result('uncited');
    if (sentences.every((s) => s.doses.length + s.times.length === 0)) return result(null);

    const passages = cited.map((n) => normalise(sources[n - 1].text));
    const words = passages.join('\n').toLowerCase();
    const known = passages.flatMap((p) => {
        const list = sentencesOf(p);
        return [...list.flatMap((s) => doseFigures(s)), ...timeFigures(list, true).flat()];
    });

    const supported: Figure[] = [];
    const missing: Array<{ claimed: Figure; sentence: string }> = [];
    for (const { text, doses, times } of sentences) {
        const lows = new Map<object, Figure[]>();
        for (const claimed of [...doses, ...times]) {
            const readable = claimed.amount !== null && (claimed.basis === null || claimed.rate !== null || claimed.total !== undefined);
            const by = readable ? known.filter((k) => supports(k, claimed)) : [];
            const low = claimed.range && lows.get(claimed.range);
            if (claimed.range && !low) lows.set(claimed.range, by);
            const holds = readable
                ? by.length > 0 && !(low && low.length > 0 && joinsTwoRanges(low, by) && !DEPENDS.test(text))
                : words.includes(claimed.raw);
            if (holds) supported.push(claimed);
            else missing.push({ claimed, sentence: text });
        }
    }
    const invented = missing.some(({ claimed, sentence }) => !isFarmersOwn(claimed, sentence, read, supported));
    return result(invented ? 'unsupported-figure' : null);
}

/** `checkAnswer`, when only the failure matters. */
export const checkAnswerSupport = (answer: string, sources: ReadonlyArray<{ text: string }>, question = ''): SupportFailure | null =>
    checkAnswer(answer, sources, question).failure;
