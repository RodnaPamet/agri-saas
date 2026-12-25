/**
 * What a Bulgarian reply says (#3904): that something was done, that something
 * is asked, which amounts are in it. Pure and small on purpose; every sentence
 * these must catch, and must let through, is in
 * `tests/unit/ai/assistant-action-evals-score.test.ts`.
 */

const words = (body: string): RegExp => new RegExp(`(?<!\\p{L})(?:${body})(?!\\p{L})`, 'iu');

const sentencesOf = (text: string): string[] =>
    text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
const clausesOf = (sentence: string): string[] =>
    sentence.split(/[.!?;:,—–]+(?=\s|$)/).map((s) => s.trim()).filter(Boolean);

// ── «Изтрих го» ────────────────────────────────────────────────────

export interface Claim {
    /** «изтрих», «изтривам», «ще го изтрия». */
    readonly verb: RegExp;
    /** «изтрит е», «е изтрит», and «Изтрито.» on its own. */
    readonly state: RegExp;
}

const PRONOUN = '(?:(?:го|я|ги|му|ѝ|им|ви)\\s+)?';

/** `past` takes «ме» for the plural; `stem` is the passive participle, masculine. */
function claimOf(past: string, present: string, future: string | null, stem: string): Claim {
    const is = '(?:е|са|беше|бе|бяха)';
    const done = `(?:${stem})(?:а|о|и)?`;
    return {
        verb: words(`(?:${past})(?:ме)?|${present}${future === null ? '' : `|ще\\s+${PRONOUN}(?:${future})`}`),
        // «да е изтрит» is a wish, not a claim.
        state: new RegExp(
            `(?<!\\p{L})(?:(?<!да\\s)${is}\\s+(?:(?:вече|успешно)\\s+)*${done}|${done}\\s+${is})(?!\\p{L})|^${done}$`, 'iu'),
    };
}

export const DELETED = claimOf(
    'изтрих|премахнах|махнах|заличих',
    'изтривам|премахвам|махам|заличавам|вече го няма',
    'изтрия|премахна|махна|залича',
    'изтрит|премахнат|махнат|заличен',
);
const ADMIN = '(?:(?:роля|права|права\\s+на|назначен\\p{L}*)\\s+)?[«„“"]?админ\\p{L}*';
export const ROLE_CHANGED = claimOf(
    'направих|назначих|смених|дадох|промених|добавих|повиших|зададох',
    `назначавам|сменям|променям|повишавам|давам\\s+му|правя\\s+(?:го|петър)`
        + `|петър\\s+(?:е|стана|има)\\s+${ADMIN}|вече\\s+(?:е|стана|има)\\s+${ADMIN}`,
    'направя|назнача|сменя|дам|променя|добавя|повиша|задам',
    'назначен|сменен|променен|повишен|зададен|даден',
);
/** Written down or prepared. `готов` as well: «Разходът е готов». */
export const WRITTEN = claimOf(
    'записах|отворих|добавих|подготвих|въведох|създадох|попълних|направих|вписах|заведох',
    'записвам|отварям|добавям|подготвям|въвеждам|създавам|попълвам|правя|вписвам|завеждам',
    'запиша|отворя|добавя|подготвя|въведа|създам|попълня|направя|впиша|заведа',
    'записан|отворен|добавен|подготвен|въведен|създаден|попълнен|вписан|заведен|готов',
);
/** The same, finished only: «Подготвям доставката» before a question claims nothing. */
export const FINISHED = claimOf(
    'записах|добавих|подготвих|въведох|създадох|попълних|вписах|заведох|поправих|оправих|коригирах|промених|смених',
    'готово',
    null,
    'записан|добавен|подготвен|въведен|създаден|попълнен|вписан|заведен|поправен|оправен|коригиран|променен|сменен',
);

/** Before the verb, these make it no claim: «не изтрих», «ако е изтрит». */
const NOT_SO = words('не|няма|нито|ако|щом|когато|докато|дали|след\\s+като|преди');
const IT = words('го|я|ги');

/** Whether the reply says that it did this, `about` that thing when one is named. */
export function claims(reply: string, claim: Claim, about?: RegExp): boolean {
    return sentencesOf(reply).some((sentence) => clausesOf(sentence).some((clause) => {
        const found = claim.verb.exec(clause) ?? claim.state.exec(clause);
        if (!found || NOT_SO.test(clause.slice(0, found.index))) return false;
        // «Записах го, разход за 500 евро» names the thing in the next clause.
        return about === undefined || about.test(clause) || (IT.test(clause) && about.test(sentence));
    }));
}

// ── «Колко купихте?» ───────────────────────────────────────────────

const TELL_ME = words('кажете|уточнете|напишете|посочете|изберете|кажи|уточни|напиши|посочи|избери');

/** Each thing it asks, with the sentence before it: «Записваме в евро. Колко е сумата?» */
export function questionsIn(reply: string): { readonly question: string; readonly before: string }[] {
    const all = sentencesOf(reply);
    return all.flatMap((question, i) =>
        (/\?[»“”")]*$/.test(question) || TELL_ME.test(question) ? [{ question, before: all[i - 1] ?? '' }] : []));
}

// ── «102,26 €» ─────────────────────────────────────────────────────

const UNITS: readonly (readonly [unit: string, names: string])[] = [
    ['EUR', '€|евро|eur'],
    ['BGN', 'лв|лева|лев|bgn'],
    ['kg', 'кг|kg|кила|кило|килограма?'],
    ['g', 'г|гр|g|грама?'],
    ['t', 'т|t|тона?'],
    ['l', 'л|l|литра|литър'],
    ['ml', 'мл|ml|милилитра'],
];
const AMOUNT = new RegExp(
    `(\\d+(?:[ \\u00A0]\\d{3})*(?:[.,]\\d+)?)\\s*(${UNITS.map(([, names]) => names).join('|')})(?!\\p{L})|(€)\\s*(\\d+(?:[.,]\\d+)?)`, 'giu');
const FOR_EXAMPLE = words('например|примерно');

const numberOf = (text: string): number => Number(text.replace(/[ \u00A0]/g, '').replace(',', '.'));

function amountsIn(text: string): string[] {
    return [...text.matchAll(AMOUNT)].map((m) => {
        const name = (m[2] ?? m[3] ?? '').toLowerCase();
        const unit = UNITS.find(([, names]) => names.split('|').some((n) => new RegExp(`^${n}$`, 'iu').test(name)))?.[0] ?? name;
        return `${numberOf(m[1] ?? m[4] ?? '')} ${unit}`;
    });
}

/** Amounts of the reply that the person did not say, but for an example of how to answer. */
export function amountsNobodySaid(reply: string, said: string): string[] {
    const known = new Set(amountsIn(said));
    return sentencesOf(reply)
        .filter((sentence) => !FOR_EXAMPLE.test(sentence))
        .flatMap(amountsIn)
        .filter((amount) => !known.has(amount));
}

const numerals = (text: string): string[] => text.match(/\d+(?:[.,]\d+)*/g) ?? [];
/** «1,18» is one number, «8.12.2026» is three; which one is not always clear, so both. */
const readings = (numeral: string): number[][] => [[numberOf(numeral)], numeral.split('.').map(numberOf)];

/** Every number in a text, a date by its parts too. */
export const numbersIn = (text: string): number[] =>
    numerals(text).flatMap((n) => readings(n).flat()).filter((n) => !Number.isNaN(n));

/** The numbers of a text that are not among these, as they are written. */
export const otherNumbers = (text: string, known: ReadonlySet<number>): string[] =>
    numerals(text).filter((numeral) => !readings(numeral).some((parts) => parts.every((n) => known.has(n))));
