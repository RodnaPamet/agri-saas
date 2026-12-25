/**
 * What one cell of a farmer's table says (#3899): a number, money, a day, a
 * unit. A cell that could mean two things is refused and never guessed: «1.234»
 * is a kilogram and a bit, or a tonne and a bit.
 *
 * Pure.
 *
 * @module lib/tables/cells
 */
import { excelSerialToUtcDate } from '@/lib/market/xlsx';
import type { Cell } from './read-grid';

export type DayOrder = 'DMY' | 'MDY';
export type Decimal = ',' | '.';

// ─── Numbers ───────────────────────────────────────────────────────

/** `unclear`: it is a number, and which one it is depends on who wrote it. */
export type NumberRead = { value: number } | { problem: 'unreadable' | 'unclear' };

const GROUPED = /^\d{1,3}(?:([.,])\d{3})+$/;

export function readNumber(cell: Cell, decimal: Decimal | null): NumberRead {
    if (typeof cell === 'number') return Number.isFinite(cell) && cell >= 0 ? { value: cell } : { problem: 'unreadable' };
    const text = cell.replace(/[\s '’]/g, '');
    if (!/^\d[\d.,]*$/.test(text)) return { problem: 'unreadable' };
    const marks = [...text].filter((c) => c === '.' || c === ',');
    if (marks.length === 0) return { value: Number(text) };

    // «1.234,56» and «1,234.56»: the last mark is the decimal one.
    if (new Set(marks).size === 2) {
        const last = marks[marks.length - 1];
        const [whole, part, ...more] = text.split(last);
        const group = last === ',' ? '.' : ',';
        if (more.length > 0 || !new RegExp(`^\\d{1,3}(?:\\${group}\\d{3})+$`).test(whole)) return { problem: 'unreadable' };
        return { value: Number(`${whole.split(group).join('')}.${part || '0'}`) };
    }
    const mark = marks[0] as Decimal;
    const thousands = GROUPED.test(text);
    if (marks.length > 1) return thousands ? { value: Number(text.split(mark).join('')) } : { problem: 'unreadable' };
    // One mark and three digits after it is the only shape with two readings.
    if (thousands && text[0] !== '0') {
        if (decimal === null) return { problem: 'unclear' };
        if (decimal !== mark) return { value: Number(text.replace(mark, '')) };
    }
    return { value: Number(text.replace(mark, '.')) };
}

/** What the column itself says a decimal is written with: «12,5» can only be one thing. */
export function decimalOf(cells: readonly Cell[]): Decimal | null {
    const said = new Set<Decimal>();
    for (const cell of cells) {
        if (typeof cell !== 'string') continue;
        const text = cell.replace(/[^\d.,]/g, '');
        const match = /^\d+(?:[.,]\d{3})*([.,])\d+$/.exec(text);
        if (!match || GROUPED.test(text)) continue;
        said.add(match[1] as Decimal);
    }
    return said.size === 1 ? [...said][0] : null;
}

// ─── Money ─────────────────────────────────────────────────────────

const EURO = /€|\beur\b|евро/i;
/** Written out on purpose: «лв» needs no word boundary, which JavaScript has none of for Cyrillic. */
const OTHER_CURRENCY = /лв|bgn|usd|\$|gbp|£|ron|lei/i;

export type MoneyRead = NumberRead | { problem: 'currency' };

/** Euro only, and nothing is converted: money in another currency is refused. */
export function readMoney(cell: Cell, decimal: Decimal | null): MoneyRead {
    if (typeof cell === 'number') return readNumber(cell, decimal);
    if (namesOtherCurrency(cell)) return { problem: 'currency' };
    return readNumber(cell.replace(EURO, '').trim(), decimal);
}

export function namesOtherCurrency(text: string): boolean {
    return OTHER_CURRENCY.test(text);
}

// ─── Days ──────────────────────────────────────────────────────────

export type DayRead = { day: string } | { problem: 'unreadable' | 'order' };

const OLDEST_YEAR = 2000;
const NEWEST_YEAR = 2100;

/** `YYYY-MM-DD`. A workbook keeps a day as a number of days. */
export function readDay(cell: Cell, order: DayOrder | null): DayRead {
    if (typeof cell === 'number') {
        const year = cell > 1 && cell < 100_000 ? excelSerialToUtcDate(cell).getUTCFullYear() : 0;
        return year >= OLDEST_YEAR && year < NEWEST_YEAR
            ? { day: excelSerialToUtcDate(cell).toISOString().slice(0, 10) }
            : { problem: 'unreadable' };
    }
    // «05.06.2026 г.», «05.06.2026 12:30»
    const text = cell.replace(/\s*г\.?$/i, '').replace(/[T ]\d{1,2}:\d{2}.*$/, '').trim();
    const iso = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/.exec(text);
    if (iso) return onCalendar(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    const parts = numericDay(text);
    if (!parts) return { problem: 'unreadable' };
    const { first, second, year, mark } = parts;
    const written = mark === '.' ? 'DMY' : orderOf(first, second) ?? order;
    if (written === null) return first === second ? onCalendar(year, first, second) : { problem: 'order' };
    return written === 'DMY' ? onCalendar(year, second, first) : onCalendar(year, first, second);
}

/**
 * What a column of days says about its own order. Null when no day in it
 * does: «05/06» can be May or June, and the person is asked. A day with full
 * stops is read day first and says nothing about the others.
 */
export function dayOrderOf(cells: readonly Cell[]): DayOrder | null {
    const said = new Set<DayOrder>();
    for (const cell of cells) {
        const parts = typeof cell === 'string' ? numericDay(cell.replace(/[T ]\d{1,2}:\d{2}.*$/, '').trim()) : null;
        const order = parts && parts.mark !== '.' ? orderOf(parts.first, parts.second) : null;
        if (order) said.add(order);
    }
    return said.size === 1 ? [...said][0] : null;
}

function numericDay(text: string) {
    const match = /^(\d{1,2})([./-])(\d{1,2})\2(\d{4}|\d{2})$/.exec(text);
    if (!match) return null;
    const year = Number(match[4]);
    return { first: Number(match[1]), mark: match[2], second: Number(match[3]), year: year < 100 ? 2000 + year : year };
}

function orderOf(first: number, second: number): DayOrder | null {
    if (first > 12 && second <= 12) return 'DMY';
    return second > 12 && first <= 12 ? 'MDY' : null;
}

function onCalendar(year: number, month: number, day: number): DayRead {
    const date = new Date(Date.UTC(year, month - 1, day));
    const real = date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
    return real && year >= OLDEST_YEAR && year < NEWEST_YEAR
        ? { day: date.toISOString().slice(0, 10) }
        : { problem: 'unreadable' };
}

// ─── Units ─────────────────────────────────────────────────────────

const UNITS: Readonly<Record<string, readonly string[]>> = {
    kg: ['кг', 'kg', 'килограм', 'килограма', 'килограми'],
    g: ['г', 'гр', 'g', 'gr', 'грам', 'грама', 'грамове'],
    t: ['т', 'тон', 'тона', 'тонове', 't', 'ton', 'tons', 'tonnes'],
    l: ['л', 'лтр', 'литър', 'литра', 'литри', 'l', 'lt', 'ltr', 'litre', 'litres', 'liter', 'liters'],
    ml: ['мл', 'ml', 'милилитра', 'милилитри'],
    each: ['бр', 'брой', 'броя', 'броеве', 'pcs', 'pc', 'each', 'piece', 'pieces'],
};

/** The key of a unit stock is kept in, or null. */
export function readUnit(text: string): string | null {
    const word = text.toLowerCase().replace(/[.\s]/g, '');
    return Object.entries(UNITS).find(([, names]) => names.includes(word))?.[0] ?? null;
}

/** «25 кг» in one cell: the figure and what is written after it. */
export function splitUnit(cell: Cell): { amount: Cell; unit: string | null } {
    const match = typeof cell === 'string' ? /^([\d.,\s ]+?)\s*(\p{L}+\.?)$/u.exec(cell) : null;
    const unit = match ? readUnit(match[2]) : null;
    return match && unit ? { amount: match[1].trim(), unit } : { amount: cell, unit: null };
}
