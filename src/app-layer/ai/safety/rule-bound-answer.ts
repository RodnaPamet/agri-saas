/**
 * An answer about harvesting says what the rules concluded, and nothing else (#4042;
 * owner, 2026-12-27).
 *
 * The rule works the first allowed day out. The model only puts it in words, and a
 * model can still say «да» or another day. So after it has written: a permission the
 * rule did not give, and a day that stands nowhere in what was read or asked, are
 * not shown. The server's own sentence goes in their place, as a dose without a
 * source is not shown today (`answer-support.ts`).
 *
 * It reads words and is not a proof: it holds the clear cases, in Bulgarian and
 * English, and the prompt holds the rest.
 */
import type { HarvestAnswer } from '../assistant/waiting';

const MONTHS: Readonly<Record<string, number>> = {
    януари: 1, февруари: 2, март: 3, април: 4, май: 5, юни: 6, юли: 7, август: 8, септември: 9, октомври: 10, ноември: 11, декември: 12,
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
};
const NAMES = Object.keys(MONTHS).join('|');
const two = (n: number) => String(n).padStart(2, '0');

/** Every day named in a text, as `MM-DD`: a year is often left out. */
export function daysIn(text: string): Set<string> {
    const days = new Set<string>();
    const add = (month: number, day: number) => { if (month >= 1 && month <= 12 && day >= 1 && day <= 31) days.add(`${two(month)}-${two(day)}`); };
    for (const [, , month, day] of text.matchAll(/(?<!\d)(\d{4})-(\d{2})-(\d{2})/gu)) add(Number(month), Number(day));
    for (const [, day, month] of text.matchAll(/(?<![\d.,])(\d{1,2})\.(\d{2})(?:\.\d{2,4})?(?![\d%]|\s*(?:л|мл|кг|г|т|ха|дка|лв|€|%))/giu)) add(Number(month), Number(day));
    for (const [, day, name] of text.matchAll(new RegExp(`(?<!\\d)(\\d{1,2})(?:-?(?:ви|ри|ти|ми|st|nd|rd|th))?\\s+(${NAMES})`, 'giu'))) add(MONTHS[name!.toLowerCase()]!, Number(day));
    for (const [, name, day] of text.matchAll(new RegExp(`(${NAMES})\\s+(\\d{1,2})(?!\\d)`, 'giu'))) add(MONTHS[name!.toLowerCase()]!, Number(day));
    return days;
}

const HARVESTING = /жън|жътв|прибер|прибир|(?<![а-я])бер(?:а|е|ем|ете|ат|итба)|овърш|harvest|pick(?:ing)?(?![a-z])/iu;
const ASKED_WHETHER = /мога|може|кога|готов|изтек|карантин|can i|may i|when|waiting period/iu;

/** «Мога ли да жъна Юг 1?» and its like. */
export function asksToHarvest(question: string): boolean {
    return HARVESTING.test(question) && ASKED_WHETHER.test(question);
}

/** A sentence that lets it happen: not one that says no, or from when. */
function permits(text: string): boolean {
    if (/^\s*(?:да|yes)(?=[\s,.!–—-])/iu.test(text)) return true;
    return text.split(/(?<=[.!?\n])\s+/u).some((sentence) =>
        HARVESTING.test(sentence)
        && /може(?:те|м|ш)?(?![а-я])|спокойно|няма пречк|свободно|you (?:can|may)|go ahead|safe to/iu.test(sentence)
        && !/(?<![а-я])не(?![а-я])|няма как|(?:^|\s)(?:от|след|чак|едва|до)\s|(?:not|n't|after|from|until|once|only)\b/iu.test(sentence.replace(/няма пречк/iu, '')));
}

const calls = (text: string) => /безопасн|safe(?![a-z])/iu.test(text);

const bgDay = (iso: string) => iso.split('-').reverse().join('.');

/** An answer that rests on a spray whose period nobody recorded: no day is permission (#4060). */
const unsure = (answer: HarvestAnswer) => (answer.periodNotRecorded?.length ?? 0) > 0;

/** «Може да жънете от 22 юни» where only «не по-рано от» is known. */
function permitsFromADay(text: string): boolean {
    return text.split(/(?<=[.!?\n])\s+/u).some((sentence) =>
        /може(?:те|м|ш)?(?![а-я])|разрешен|възможно|(?<![а-я])(?:от|след)\s.{0,40}(?:жън|прибир|прибер)|(?:жън|прибир|прибер).{0,40}\s(?:от|след)\s|(?:can|may)(?![a-z])|allowed/iu.test(sentence)
        && !/(?<![а-я])(?:не|ако|преди)(?![а-я])|най-рано|провер|потвърд|няма как|\b(?:not|if|unless|before|earliest|check|confirm)\b|n't/iu.test(sentence));
}

const saysPeriodMissing = (text: string) =>
    /етикет|(?:не е|не са|без|няма)\s+(?:\S+\s+){0,3}?(?:записан|посочен|въведен|известен)|неизвест|label|not recorded|no .{0,30}recorded|unknown/iu.test(text);

function sentenceOf(answer: HarvestAnswer, english: boolean): string {
    type Spray = { product?: string; sprayedOn?: string; periodDays?: number | null };
    const field = answer.fields?.length === 1 ? answer.fields[0]! : null;
    const spray = answer.because?.[0] as Spray | undefined;
    const on = (one: Spray | undefined) => (one?.sprayedOn ? bgDay(one.sprayedOn) : '');
    const missing = [...new Set(((answer.periodNotRecorded ?? []) as readonly Spray[]).map((one) =>
        english ? `${one.product ?? ''}, sprayed on ${on(one)}` : `${one.product ?? ''}, пръскано на ${on(one)}`))].join('; ');
    if (answer.answer === 'WAIT') {
        const place = field ? (english ? ` for ${field}` : ` за ${field}`) : '';
        const reason = english
            ? `${spray?.product ?? ''}, sprayed on ${on(spray)}, has a waiting period of ${spray?.periodDays} days.`
            : `${spray?.product ?? ''}, пръскано на ${on(spray)}, е с карантинен срок ${spray?.periodDays} дни.`;
        if (unsure(answer)) {
            const day = bgDay((answer.notBefore ?? answer.harvestFrom)!);
            return english
                ? `Not yet${place}, and not before ${day}: ${reason} I cannot confirm a day. No waiting period is recorded for: ${missing}. Check the label.`
                : `Още не${place}, и не по-рано от ${day}: ${reason} Не мога да потвърдя ден. Няма записан карантинен срок за: ${missing}. Проверете етикета.`;
        }
        const from = bgDay(answer.harvestFrom!);
        return english ? `Not yet${place}. It may be harvested from ${from}: ${reason}` : `Още не${place}. Може да се прибира от ${from}: ${reason}`;
    }
    if (answer.answer === 'UNKNOWN') {
        return english
            ? `I cannot confirm it. No waiting period is recorded for: ${missing}. Check the label.`
            : `Не мога да потвърдя. Няма записан карантинен срок за: ${missing}. Проверете етикета.`;
    }
    return english
        ? 'No recorded spraying stands in the way. Only what is in the diary was checked.'
        : 'Няма записано пръскане, което да пречи. Проверено е само записаното в дневника.';
}

export interface BoundAnswer {
    text: string;
    /** Why the model's words were not shown as they were; null when they were. */
    changed: 'NOT_CHECKED' | 'PERMISSION' | 'DAY' | 'DAY_LEFT_OUT' | 'UNKNOWN_LEFT_OUT' | null;
}

export function boundByRules(
    text: string,
    { question, read, answers, today, cannotCheck = false }: {
        question: string;
        /** All that this turn read: the tools' results, as the model saw them. */
        read: readonly string[];
        answers: readonly HarvestAnswer[];
        today: string;
        /** Whoever asks has no tool for it (a machine operator): no field they name would help. */
        cannotCheck?: boolean;
    },
): BoundAnswer {
    const known = answers.filter(({ answer }) => answer !== 'WHICH_FIELD');
    const english = !/[а-я]/iu.test(text);
    if (known.length === 0) {
        // Asked, and answered from nothing.
        if (!asksToHarvest(question) || !permits(text)) return { text, changed: null };
        if (cannotCheck) {
            return {
                changed: 'NOT_CHECKED',
                text: english
                    ? 'I cannot check that here. Ask the owner or the administrator of the farm.'
                    : 'Не мога да проверя това тук. Попитайте собственика или администратора на стопанството.',
            };
        }
        return {
            changed: 'NOT_CHECKED',
            text: english
                ? 'I cannot say without checking the recorded sprayings. Which field do you mean?'
                : 'Не мога да кажа, без да проверя записаните пръскания. За кое поле питате?',
        };
    }
    const own = known.map((answer) => sentenceOf(answer, english)).join('\n');
    const standsInTheWay = known.every(({ answer }) => answer !== 'NOTHING_RECORDED');
    if (calls(text) || (standsInTheWay && permits(text)) || (known.some(unsure) && permitsFromADay(text))) return { text: own, changed: 'PERMISSION' };

    const near = [-1, 0, 1, 2].map((n) => new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10));
    const heard = daysIn([question, ...read, ...near].join('\n'));
    if ([...daysIn(text)].some((day) => !heard.has(day))) return { text: own, changed: 'DAY' };

    const said = daysIn(text);
    const missing = known.filter((a) => a.answer === 'WAIT' && !said.has((a.harvestFrom ?? a.notBefore)!.slice(5)));
    if (known.some(unsure) && !saysPeriodMissing(text)) {
        return { text: `${text.trim()}\n\n${known.filter((a) => unsure(a) || missing.includes(a)).map((a) => sentenceOf(a, english)).join('\n')}`, changed: 'UNKNOWN_LEFT_OUT' };
    }
    return missing.length === 0 ? { text, changed: null }
        : { text: `${text.trim()}\n\n${missing.map((a) => sentenceOf(a, english)).join('\n')}`, changed: 'DAY_LEFT_OUT' };
}
