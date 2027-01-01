/**
 * Every CSV a person downloads, written once (owner decision, 1 January 2027).
 *
 * Excel splits a CSV by the computer's own list separator: `;` in Bulgaria,
 * where the comma is the decimal sign. So the reader's language decides both,
 * and `readGrid`, which reads a table back, pairs them the same way. There is no
 * `sep=` line: with one, Excel stops reading the file as UTF-8.
 */
import { escapeCSV } from '@/lib/reports/csv-escape';
import type { Locale } from '@/lib/i18n/locales';

/** Text stays text. A number and a `csvDay` are read by the spreadsheet as what they are. */
export type CsvCell = string | number | null | undefined | CsvDay;
export type CsvDay = { day: string };

/** `YYYY-MM-DD`, which Excel reads as a date in every language. */
export const csvDay = (day: string | null | undefined): CsvDay | null => (day ? { day } : null);

const GAP = '[ \\u00a0./-]*';
const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?'
    + '|яну(?:ари)?|фев(?:руари)?|март?|апр(?:ил)?|май|юни|юли|авг(?:уст)?|септ?(?:ември)?|окт(?:омври)?|ное(?:мври)?|дек(?:ември)?)';
/** «12.03.2026 г.», as a date is written in Bulgarian. */
const YEAR = '(?:[ \\u00a0]*г\\.?)?';
const SPOILT = [
    // 0012, 12-03, 3/4, 68134.1.1, 10:30, +359 888, 1 234,5, 1E5
    /^[\d .,:/()+\u00a0-]*\d[\d .,:/()+\u00a0-]*(?:e[+-]?\d+|г\.?)?$/i,
    // 1-MAR, 5 май 2026, MAR1, MAR 1, 2026
    new RegExp(`^\\d{1,4}${GAP}${MONTH}${GAP}\\d{0,4}${YEAR}$`, 'i'),
    new RegExp(`^${MONTH}${GAP}\\d{1,4}(?:[ ,./-]+\\d{1,4})?${YEAR}$`, 'i'),
    // 10:30 pm
    /^\d[\d:]* +[ap]m?$/i,
];
/**
 * A formula in the middle of a text. A computer that splits on the other separator,
 * or is told to, does not see our quotes, and would start a cell there.
 */
const INNER_FORMULA = /[;,\t\r\n]"*(?=[=+\-@])/g;
/** Excel takes no longer text inside a formula. */
const QUOTED_MAX = 255;

/** Not a line break or a tab: text with one is left as it is by a spreadsheet, and could end our cell elsewhere. */
const OUTER_SPACE = /^[ \u00a0]+|[ \u00a0]+$/g;

/** Would a spreadsheet turn this text into a number, a date or a time? */
export function spreadsheetSpoils(text: string): boolean {
    return text.length <= QUOTED_MAX && SPOILT.some((form) => form.test(text.replace(OUTER_SPACE, '')));
}

/** A number as it is written inside a sentence in the file. */
export function csvNumber(value: number, locale: Locale): string {
    if (!Number.isFinite(value)) return '';
    return locale === 'bg' ? String(value).replace('.', ',') : String(value);
}

function write(cell: CsvCell, locale: Locale): string {
    if (typeof cell === 'number') return csvNumber(cell, locale);
    if (cell === null || cell === undefined) return '';
    if (typeof cell === 'object') return /^\d{4}-\d{2}-\d{2}$/.test(cell.day) ? cell.day : write(cell.day, locale);
    // `="0012"`: the spreadsheet shows 0012 and leaves it alone. Only digits, signs and a
    // month's name can be here, so nothing in it can close the quotes.
    if (spreadsheetSpoils(cell) && cell.search(INNER_FORMULA) < 0) return `"=""${cell}"""`;
    const escaped = escapeCSV(cell.replace(INNER_FORMULA, "$&'"));
    return escaped.startsWith('"') || !escaped.includes(';') ? escaped : `"${escaped}"`;
}

/** An empty row is a blank line. */
export function writeCsv(rows: readonly (readonly CsvCell[])[], locale: Locale): string {
    const separator = locale === 'bg' ? ';' : ',';
    const lines = rows.map((row) => row.map((cell) => write(cell, locale)).join(separator));
    // The mark tells Excel the text is UTF-8.
    return '\uFEFF' + lines.join('\r\n');
}
