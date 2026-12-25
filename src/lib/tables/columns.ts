/**
 * Which column of a farmer's table is which (#3899), by what is written over
 * it. A guess the person sees and can change; nothing is saved from it.
 *
 * Pure.
 *
 * @module lib/tables/columns
 */
import { looksLikeEgn } from '@/lib/bg-identifiers';
import type { Cell, Grid } from './read-grid';

export const TABLE_KINDS = ['stock', 'costs', 'fields'] as const;
export type TableKind = (typeof TABLE_KINDS)[number];

/**
 * The fields of each kind, with the words their columns are headed with, the
 * likeliest first. A word matches a whole heading, or a heading that starts
 * with it.
 */
export const TABLE_FIELDS = {
    stock: {
        product: ['продукт', 'артикул', 'наименование', 'стока', 'материал', 'препарат', 'тор', 'име', 'product', 'item', 'name'],
        quantity: ['количество', 'к-во', 'кол', 'налично', 'наличност', 'quantity', 'qty'],
        unit: ['мярка', 'мерна единица', 'м.е', 'ме', 'ед.мярка', 'unit'],
        unitPrice: ['ед.цена', 'ед. цена', 'единична цена', 'цена', 'unit price', 'price'],
        totalPrice: ['стойност', 'обща цена', 'сума', 'общо', 'total', 'amount'],
        category: ['категория', 'вид', 'група', 'тип', 'category', 'type'],
        supplier: ['доставчик', 'фирма', 'контрагент', 'supplier'],
        lot: ['партида', 'lot', 'batch'],
        receivedOn: ['дата', 'доставено', 'получено', 'дата на доставка', 'date', 'received'],
        expiresOn: ['срок на годност', 'годен до', 'годност', 'expiry', 'expires'],
    },
    costs: {
        day: ['дата', 'date', 'ден'],
        amount: ['сума', 'стойност', 'разход', 'общо', 'цена', 'amount', 'total', 'cost'],
        category: ['категория', 'вид', 'група', 'тип', 'перо', 'category', 'type'],
        supplier: ['доставчик', 'фирма', 'контрагент', 'получател', 'supplier', 'vendor'],
        description: ['описание', 'основание', 'за какво', 'бележка', 'забележка', 'наименование', 'description', 'note'],
    },
    fields: {
        field: ['парцел', 'поле', 'име на парцел', 'номер на парцел', 'име', 'field', 'parcel', 'name'],
        cadastralId: ['идентификатор', 'каис', 'кадастрален', 'имот', 'cadastral'],
        nickname: ['познато име', 'прякор', 'наричан', 'nickname'],
        crop: ['култура', 'посев', 'crop'],
        landDistrict: ['землище', 'land district'],
        locality: ['местност', 'locality'],
        store: ['склад', 'store'],
    },
} as const satisfies Record<TableKind, Record<string, readonly string[]>>;

/** What a row of the kind cannot do without. */
export const REQUIRED_FIELDS: Record<TableKind, readonly string[]> = {
    stock: ['product', 'quantity'],
    costs: ['day', 'amount'],
    fields: [],
};

/** Field → column. */
export type ColumnMap = Record<string, number>;

const plain = (text: Cell) =>
    String(text)
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .replace(/[:*]+$/, '')
        .trim();

/** How well a heading fits: 0 is not at all. */
function fits(heading: string, words: readonly string[]): number {
    for (const [i, word] of words.entries()) {
        if (heading === word) return 100 - i;
        // «Количество (кг)», «Цена, €»: the word and then no letter.
        if (heading.startsWith(word) && !/^\p{L}/u.test(heading.slice(word.length))) return 50 - i;
    }
    return 0;
}

/** Each field takes its best heading, best matches first, and a column is taken once. */
export function guessColumns(kind: TableKind, headings: readonly Cell[]): ColumnMap {
    const found = Object.entries(TABLE_FIELDS[kind]).flatMap(([field, words]) =>
        headings.map((heading, column) => ({ field, column, score: fits(plain(heading), words) })),
    );
    const map: ColumnMap = {};
    for (const { field, column, score } of found.sort((a, b) => b.score - a.score)) {
        if (score === 0) break;
        if (map[field] === undefined && !Object.values(map).includes(column)) map[field] = column;
    }
    return map;
}

/** The kind whose fields the headings name most, required ones first. Stock when they name none. */
export function guessKind(headings: readonly Cell[]): TableKind {
    const score = (kind: TableKind) => {
        const map = guessColumns(kind, headings);
        const needed = REQUIRED_FIELDS[kind];
        const whole = kind === 'fields' ? map.field !== undefined || map.cadastralId !== undefined : needed.every((f) => f in map);
        return (whole ? 100 : 0) + Object.keys(map).length;
    };
    return [...TABLE_KINDS].reduce((best, kind) => (score(kind) > score(best) ? kind : best));
}

/** Titles over a table are a few lines, not a page. */
const HEADER_WITHIN = 15;

/** The row the columns are named in: the one that names most, or the first with two cells. */
export function headerRowOf(rows: readonly Cell[][]): number {
    const named = rows.slice(0, HEADER_WITHIN).map((row) => {
        const words = row.filter((cell) => typeof cell === 'string' && cell !== '');
        const known = Math.max(...TABLE_KINDS.map((kind) => Object.keys(guessColumns(kind, row)).length));
        return { known, cells: words.length };
    });
    const best = Math.max(...named.map((row) => row.known));
    if (best >= 2) return named.findIndex((row) => row.known === best);
    return Math.max(0, named.findIndex((row) => row.cells >= 2));
}

// ─── Personal numbers ──────────────────────────────────────────────

const PERSONAL_HEADING = /(?:^|[^\p{L}])(?:егн|лнч|egn)(?:[^\p{L}]|$)|единен граждански|личен номер|лична карта/iu;
const TEN_DIGITS = /(?<!\d)\d{10}(?!\d)/g;

/**
 * The grid without anybody's ЕГН, before anything else reads it: not shown,
 * not sent on, not stored (owner, 2026-10-24). A column headed so, or where
 * half the values are such numbers, goes whole; a number met elsewhere is
 * blanked in its cell.
 */
export function withoutPersonalNumbers(grid: Grid, header: number): { grid: Grid; droppedColumns: number; blankedCells: number } {
    const body = grid.rows.slice(header + 1);
    const width = grid.rows[0]?.length ?? 0;
    const keep = Array.from({ length: width }, (_, column) => column).filter((column) => {
        if (PERSONAL_HEADING.test(String(grid.rows[header]?.[column] ?? ''))) return false;
        const cells = body.map((row) => String(row[column])).filter((cell) => cell !== '');
        const personal = cells.filter((cell) => looksLikeEgn(cell.trim())).length;
        return personal === 0 || personal * 2 < cells.length;
    });
    let blankedCells = 0;
    const clean = (cell: Cell): Cell => {
        const text = String(cell);
        const cleaned = text.replace(TEN_DIGITS, (digits) => (looksLikeEgn(digits) ? '' : digits));
        if (cleaned === text) return cell;
        blankedCells += 1;
        return cleaned.trim();
    };
    const rows = grid.rows.map((row) => keep.map((column) => clean(row[column])));
    return { grid: { ...grid, rows }, droppedColumns: width - keep.length, blankedCells };
}

const TOTAL_ROW = /^(?:общо|всичко|сума|тотал|total|sum)(?![\p{L}])/iu;

/** «Общо» at the foot of a table is not one more delivery. */
export function isTotalRow(row: readonly Cell[]): boolean {
    const first = row.find((cell) => cell !== '');
    return typeof first === 'string' && TOTAL_ROW.test(first);
}
