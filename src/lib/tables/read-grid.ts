/**
 * A table file into rows of cells (#3899): .xlsx or .csv, the first sheet.
 *
 * No AI and nothing stored: the bytes are read and forgotten. A table past the
 * limits is refused and not cut, because a person who loses the end of a list
 * finds out months later.
 *
 * @module lib/tables/read-grid
 */
import { codedBadRequest, codedClientError } from '@/lib/errors/types';
import { readXlsxSheet, XlsxError } from '@/lib/market/xlsx';

export const TABLE_MAX_ROWS = 2_000;
export const TABLE_MAX_COLUMNS = 50;
export const TABLE_MAX_BYTES = 5 * 1024 * 1024;
/** Titles and empty lines over the header, and a sheet formatted to its end. */
const SPARE_ROWS = 500;
/** A cell is a word or a sentence. A longer one is a document pasted into a cell. */
const CELL_MAX_LENGTH = 500;
/** A sheet of `TABLE_MAX_ROWS` × `TABLE_MAX_COLUMNS` long cells is a tenth of this. */
const UNPACKED_MAX_BYTES = 48 * 1024 * 1024;

/** A number only from a workbook, which knows its numbers. */
export type Cell = string | number;

export interface Grid {
    /** Each as long as the widest one; an empty cell is ''. */
    rows: Cell[][];
    /** The number the person sees beside each row in their program. */
    lines: number[];
    /**
     * What a decimal is written with, when the file itself says so: a program
     * that separates cells with a comma cannot also write decimals with it.
     */
    decimal: ',' | '.' | null;
}

const tooLong = () =>
    codedClientError(413, 'TABLE_TOO_LONG', `A table of at most ${TABLE_MAX_ROWS} rows can be read.`, { limit: TABLE_MAX_ROWS });
const tooWide = () =>
    codedClientError(413, 'TABLE_TOO_WIDE', `A table of at most ${TABLE_MAX_COLUMNS} columns can be read.`, {
        limit: TABLE_MAX_COLUMNS,
    });
const unreadable = () => codedBadRequest('TABLE_NOT_READABLE', 'That file is not a table that can be read. Save it as .xlsx or .csv.');

export async function readGrid(bytes: Buffer): Promise<Grid> {
    if (bytes.length === 0) throw codedBadRequest('FILE_EMPTY', 'The file is empty.');
    if (bytes.length > TABLE_MAX_BYTES) throw codedBadRequest('FILE_TOO_LARGE', 'The file is too large.', { maxBytes: String(TABLE_MAX_BYTES) });
    const grid = bytes.subarray(0, 2).toString('latin1') === 'PK' ? await fromWorkbook(bytes) : fromText(bytes);
    return withinLimits(grid);
}

function withinLimits(grid: Grid): Grid {
    const kept = grid.rows
        .map((row, i) => ({ row: row.map(tidy), line: grid.lines[i] }))
        .filter(({ row }) => row.some((cell) => cell !== ''));
    if (kept.length === 0) throw codedBadRequest('TABLE_EMPTY', 'There is nothing in that table.');
    const width = Math.max(...kept.map(({ row }) => row.findLastIndex((cell) => cell !== '') + 1));
    if (width > TABLE_MAX_COLUMNS) throw tooWide();
    return {
        rows: kept.map(({ row }) => Array.from({ length: width }, (_, i) => row[i] ?? '')),
        lines: kept.map(({ line }) => line),
        decimal: grid.decimal,
    };
}

function tidy(cell: Cell): Cell {
    return typeof cell === 'number' ? cell : cell.replace(/[\s ]+/g, ' ').trim().slice(0, CELL_MAX_LENGTH);
}

// ─── .xlsx ─────────────────────────────────────────────────────────

async function fromWorkbook(bytes: Buffer): Promise<Grid> {
    let sheet;
    try {
        sheet = await readXlsxSheet(bytes, undefined, {
            maxBytes: TABLE_MAX_BYTES,
            maxRows: TABLE_MAX_ROWS + SPARE_ROWS,
            maxUnpackedBytes: UNPACKED_MAX_BYTES,
        });
    } catch (error) {
        if (!(error instanceof XlsxError)) throw error;
        // The reader's words are English and name parts of the archive.
        throw /over the \d+ limit/.test(error.message) ? tooLong() : unreadable();
    }
    const rows = sheet.rows.map((row) => {
        const cells: Cell[] = [];
        for (const [letters, value] of row) {
            const at = columnIndex(letters);
            // Before the array is made: «XFD» is column 16,384.
            if (at >= TABLE_MAX_COLUMNS) throw tooWide();
            cells[at] = value;
        }
        return Array.from(cells, (cell) => cell ?? '');
    });
    return { rows, lines: rows.map((_, i) => i + 1), decimal: null };
}

/** `A` → 0, `AA` → 26. */
export function columnIndex(letters: string): number {
    return [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1;
}

// ─── .csv ──────────────────────────────────────────────────────────

function fromText(bytes: Buffer): Grid {
    const text = decode(bytes);
    // A picture, a PDF or an old .xls has bytes no text has.
    if (/[\u0000-\u0008\u000e-\u001f]/.test(text.slice(0, 4096))) throw unreadable();
    const delimiter = delimiterOf(text);
    const rows = splitDelimited(text, delimiter).map((row) => row.map(unquoted));
    return {
        rows,
        lines: rows.map((_, i) => i + 1),
        decimal: delimiter === ';' ? ',' : delimiter === ',' ? '.' : null,
    };
}

/** Excel in Bulgaria writes a .csv in windows-1251, unless it is told otherwise. */
function decode(bytes: Buffer): string {
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
        return new TextDecoder('windows-1251').decode(bytes);
    }
}

/** `="0012"` is how our own files keep a code from being read as a number (`writeCsv`). */
function unquoted(cell: string): string {
    const text = /^="((?:[^"]|"")*)"$/.exec(cell)?.[1];
    return text === undefined ? cell : text.replace(/""/g, '"');
}

/** The one that splits the first lines most, outside quotes. */
function delimiterOf(text: string): string {
    const head = text.split(/\r?\n/, 10).join('\n').replace(/"[^"]*"/g, '');
    const count = (mark: string) => head.split(mark).length - 1;
    return [';', '\t', ','].reduce((best, mark) => (count(mark) > count(best) ? mark : best));
}

function splitDelimited(text: string, delimiter: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = '';
    let quoted = false;
    const endRow = () => {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        if (rows.length > TABLE_MAX_ROWS + SPARE_ROWS) throw tooLong();
    };
    for (let i = 0; i < text.length; i += 1) {
        const c = text[i];
        if (quoted) {
            if (c !== '"') cell += c;
            else if (text[i + 1] === '"') {
                cell += '"';
                i += 1;
            } else quoted = false;
        } else if (c === '"' && cell === '') quoted = true;
        else if (c === delimiter) {
            row.push(cell);
            cell = '';
            if (row.length > TABLE_MAX_COLUMNS * 2) throw tooWide();
        } else if (c === '\n') endRow();
        else if (c !== '\r') cell += c;
    }
    if (cell !== '' || row.length > 0) endRow();
    return rows;
}
