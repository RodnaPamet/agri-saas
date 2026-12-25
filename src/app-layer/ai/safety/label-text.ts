/**
 * A label, a table or an answer as plain sentences, so that one set of rules
 * reads all three. Labels are laid out, not written: a unit stands in the heading
 * («Доза, мл/дка: 80–100»), a row holds bare numbers, each line is a statement
 * with no full stop, and a stored passage has lost its line breaks.
 *
 * Here a table row becomes «Доза: 60 мл/дка; Карантинен срок: 35 дни», a unit in
 * a heading moves to the number under it, and a line, a bullet or a second
 * heading starts a new sentence. Nothing here knows what a dose is.
 *
 * Limits: one table per passage, with its header row; a table with no bars at the
 * ends of its rows is read only while it keeps its line breaks; and a table written
 * in the article editor is stored cell by cell, so its numbers never meet their
 * headings.
 */
import { AREA, B, DIGITS, E, SQUARE_METRE, VOLUME_OR_MASS, joinThousands, splitSentences } from './prescriptions';

/** «a | b» over «1 | 2» is the same table as «| a | b |» over «| 1 | 2 |». */
function withOuterBars(text: string): string {
    const lines = text.split('\n');
    const bars = (line: string) => line.split('|').length - 1;
    const wide = lines.map((l) => (/^\s*\|/.test(l) ? 0 : bars(l)));
    const isRow = (i: number) => wide[i] > 0 && (wide[i] === wide[i - 1] || wide[i] === wide[i + 1]);
    return lines.map((l, i) => (isRow(i) ? `|${l}|` : l)).join('\n');
}

/**
 * A Markdown table as «heading: cell; heading: cell» lines. The line breaks may be
 * gone («| a | b | | c | d |»), so rows are counted out by the length of the first.
 */
function tableAsLines(written: string): string {
    if (!written.includes('|')) return written;
    const text = withOuterBars(written);
    const first = text.indexOf('|');
    const last = text.lastIndexOf('|');
    const cells = text.slice(first + 1, last).split('|').map((c) => c.trim());
    const columns = cells.indexOf('');
    if (first < 0 || columns < 2) return text;
    const heads = cells.slice(0, columns);
    const rows: string[] = [];
    for (let i = columns + 1; i < cells.length; i += columns + 1) {
        const row = cells.slice(i, i + columns);
        if (row.every((c) => /^:?-*:?$/.test(c))) continue;
        rows.push(row.flatMap((c, n) => (c ? [`${heads[n]}: ${c}`] : [])).join('; '));
    }
    return rows.length === 0 ? text : [text.slice(0, first), ...rows, text.slice(last + 1)].join('.\n');
}

const NOT_ITS_UNIT = `(?![.,]?\\d|\\s?-?(?:${VOLUME_OR_MASS}|дни|дена|ден|час\\p{L}*|days?|hours?|пъти|третир\\p{L}*|times)${E}|\\s?[%°/])`;
const HEADED_NUMBER = `(?:(?:min|max|мин|макс|от|до)\\p{L}*\\.?\\s)?(${DIGITS})`
    + `(?:(?:\\s?[-–—]\\s?|\\s(?:до|и|или|to|and|or|max|макс)\\.?\\s)(${DIGITS}))?${NOT_ITS_UNIT}`;
const PER = `(?:${AREA}|${SQUARE_METRE}|(?:\\d+\\s?)?(?:л|l|кг|kg)(?:\\s(?:вода|water|семена|seeds?))?|хл|hl|dt|т|t)`;
/** «Доза, мл/дка: 80–100», «Доза (мл/дка) 60», «Норма (кг, л/ха): 0,8», "(l/ha) min 0.5 max 0.8". */
const RATE_HEADING = new RegExp(
    `[,(]?\\s?${B}(?<!(?:\\d|[½¼¾⅓])[\\s-]{0,2})(?:(${VOLUME_OR_MASS})\\s?,\\s?)?((?:${VOLUME_OR_MASS})\\s?\\/\\s?(${PER}))${E}`
        + `\\s?\\)?\\s?(?:[:=–-]|(?:е|is)\\s)?\\s?${HEADED_NUMBER}`,
    'giu',
);
/** «Карантинен срок (дни): 35», «Концентрация, %: 0,15», «Доза (мл) 60». */
const UNIT_HEADING = new RegExp(
    `(?:[,(]\\s?(дни|дена|часа|часове|days|hours|%)\\s?\\)?|\\((${VOLUME_OR_MASS})\\)|\\s(дни|часа|days|hours)(?=\\s?:))\\s?[:=–-]?\\s?${HEADED_NUMBER}`,
    'giu',
);
const between = (low: string, high: string | undefined) => (high ? `${low}-${high}` : low);

function unitsToNumbers(text: string): string {
    return text
        .replace(RATE_HEADING, (_m, other: string | undefined, rate: string, per: string, low: string, high?: string) => {
            const n = between(low, high);
            return `: ${n} ${rate}${other ? ` (${n} ${other}/${per})` : ''}`;
        })
        .replace(UNIT_HEADING, (_m, a?: string, b?: string, c?: string, low = '', high?: string) => `: ${between(low, high)} ${a ?? b ?? c}`);
}

/** «- Доза: …», «2. Интервал: …», «• …», or a line that begins with a capital. */
const LINE = /\n(?:(?:[-–—•*·]|\d{1,2}[.)]) |(?=\p{Lu}))/gu;
/**
 * A second heading: «Доза: 60 мл/дка Интервал: 14 дни», with or without a dash
 * between. Only the second, or «Срок за Фалкон: 35 дни» would be cut in two.
 */
const NEXT_HEADING = /(:[^:\n]*?)\s+(?:[-–—•*·]\s+)?(?=\p{Lu}[^:\n.;]{1,40}:)/gu;
const BULLET = / [•·] /g;

/** «КС: 28 дни», not the formulation in «Карате 5 КС». */
const SHORT_NAME = /(?<![\p{L}\p{N}])(?:К\.\s?С\.?(?=[\s:])|(?<!\d\s?)КС(?=\s?(?:[:=–-]|[(,]\s?(?:дни|days))|\sе\s|\s\d+\s?дни)|[Кк]арант\.\s?срок)/gu;
/** «0,6÷0,8», «80...100». */
const RANGE_SIGN = /(\d)\s?(?:÷|\.{2,3}|…)\s?(?=\d)/g;
/** «1.000 мл», «1,500 г»: thousands, because nobody measures a thousandth of a millilitre. */
const SMALL_UNIT_THOUSANDS = new RegExp(
    `(?<![\\d.,])([1-9]\\d{0,2})[.,](\\d{3})(?=(?:\\s?[-–—]\\s?[\\d.,]+)?\\s?(?:мл|ml|г|гр|g)${E})`,
    'giu',
);
const BASIS_AFTER = /\s?[.!]\s(?:това е|тоест|this is|that is)\s(?=(?:на|за|per|for)\s)/giu;
const UNDER_EACH = new RegExp(`${B}(?:под|under)\\s((?:вс[ея]к\\p{L}*\\s|each\\s|every\\s)?(?:дърв|храст|растени|корен|стрък|tree|bush|plant))`, 'giu');

/** The text on one spelling, with a line break where a statement ends without a full stop. */
export function normalise(text: string): string {
    const lines = tableAsLines(text.replace(/\[[\d\s,;–—-]+\]/g, ' ').replace(/\*\*|__|`/g, ''))
        .replace(/[^\S\n]+/g, ' ')
        .replace(/ ?\n\s*/g, '\n')
        .replace(BULLET, '\n')
        .replace(/^ ?[-–—•*·] /, '')
        .replace(LINE, '\u2028')
        .replace(/\n/g, ' ')
        .replace(/\u2028/g, '\n');
    const plain = lines
        .replace(RANGE_SIGN, '$1-')
        .replace(SHORT_NAME, 'карантинен срок')
        .replace(/(?<!\p{L})half an? /giu, 'half ')
        .replace(/(?<!\p{L})(?:an? )?couple of /giu, '2 ');
    return unitsToNumbers(joinThousands(plain)).replace(SMALL_UNIT_THOUSANDS, '$1$2')
        // «300 мл. Това е на декар.» is one statement.
        .replace(BASIS_AFTER, ' ')
        // «По 30 г под всяко дърво» is per tree; «под 10 дка» is a size.
        .replace(UNDER_EACH, 'на $1')
        .replace(NEXT_HEADING, '$1\n');
}

/** The sentences of a normalised text. */
export const sentencesOf = (text: string): string[] => text.split('\n').flatMap(splitSentences);
