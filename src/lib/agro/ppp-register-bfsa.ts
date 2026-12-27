/**
 * The register as БАБХ exports it (#4037): report «1-а» of its public register
 * (public-iisr.bfsa.bg), one row for each authorised use under a header of two
 * rows, each use with its product, number, dose, crop and pest, and status.
 *
 * Bound by the header's words, as `ppp-register-parse.ts` binds the plain table: a
 * column that moved is found, and one that is missing refuses the file.
 */
import type { ParsedPppEntry, ParsedPppRegister } from './ppp-register-parse';
import { PppRegisterParseError, parseDose } from './ppp-register-parse';

type Cells = readonly string[];

/** The column `scripts/ppp-register-fetch.ts` adds: the crops the register's own filter finds the use under. */
export const CROPS_COLUMN = 'Култури по филтъра на регистъра';

/** A row of an authorised use, and not a header or a product's own row. */
export function isUseRow(row: Cells): boolean {
    return row.length > 9 && /^Разрешение/iu.test((row[4] ?? '').trim()) && !/издание/iu.test(row[4]!);
}

/** One use, in whichever listing it stands: the rows are numbered anew in each. */
export function rowKey(row: Cells): { key: string; text: string } {
    return { key: JSON.stringify([row[2], row[4], row[8], row[9], row[13], row[16]].map((cell) => (cell ?? '').trim())), text: row[9] ?? '' };
}

const HEAD: Readonly<Record<'product' | 'number' | 'status', RegExp>> = {
    product: /^Търговско наименование/iu, number: /^Разрешение №/iu, status: /^Статус/iu,
};
const SUBHEAD: Readonly<Record<'dose' | 'crop' | 'period', RegExp>> = {
    dose: /^Доза/iu, crop: /^Култура/iu, period: /^Карантинен срок/iu,
};

const at = (row: Cells, word: RegExp) => row.findIndex((cell) => word.test(cell.trim()));

/** The two header rows, or null when this is another file. */
function headerOf(rows: readonly Cells[]): { from: number; head: Cells; sub: Cells } | null {
    const i = rows.slice(0, 20).findIndex((row, n) => at(row, HEAD.product) >= 0 && at(row, HEAD.number) >= 0 && at(rows[n + 1] ?? [], SUBHEAD.crop) >= 0);
    return i < 0 ? null : { from: i + 2, head: rows[i]!, sub: rows[i + 1]! };
}

export function isBfsaExport(rows: readonly Cells[]): boolean {
    return headerOf(rows) !== null;
}

/** «28 дни», «35». A dash or words are no number, and none is made of them. */
function days(cell: string): number | null {
    const found = /^\s*(\d{1,3})\s*(?:дни|ден|дена)?\.?\s*$/u.exec(cell);
    return found ? Number(found[1]) : null;
}

export function readBfsaExport(rows: readonly Cells[]): ParsedPppRegister {
    const header = headerOf(rows);
    if (!header) throw new PppRegisterParseError('This is not the БАБХ export of authorised products.');
    const column = {
        product: at(header.head, HEAD.product), number: at(header.head, HEAD.number), status: at(header.head, HEAD.status),
        dose: at(header.sub, SUBHEAD.dose), crop: at(header.sub, SUBHEAD.crop), period: at(header.sub, SUBHEAD.period),
    };
    const crops = rows.slice(0, header.from).flatMap((row) => (at(row, new RegExp(`^${CROPS_COLUMN}$`, 'u')) >= 0 ? [at(row, new RegExp(`^${CROPS_COLUMN}$`, 'u'))] : []))[0];
    const missing = Object.entries(column).filter(([, index]) => index < 0).map(([name]) => name);
    if (missing.length > 0) throw new PppRegisterParseError(`The БАБХ export has no column for ${missing.join(', ')}.`);

    const entries: ParsedPppEntry[] = [];
    let skippedRows = 0;
    let unparsedDoses = 0;
    for (const row of rows.slice(header.from)) {
        const cell = (index: number) => (row[index] ?? '').trim();
        // Each product has a row of its own above its uses, with its name and nothing else.
        const productName = cell(column.product).split('\n')[0]!.trim();
        if (!/^Разрешение/iu.test(cell(column.number)) || productName === '' || cell(column.crop) === '') {
            skippedRows += 1;
            continue;
        }
        const dose = parseDose(cell(column.dose));
        if (dose.unparsed) unparsedDoses += 1;
        entries.push({
            crop: cell(column.crop),
            crops: crops === undefined ? null : cell(crops).split(';').map((crop) => crop.trim()).filter((crop) => crop !== '' && crop !== '-'),
            productName,
            pppRegistrationNo: cell(column.number).replace(/^Разрешение\s*№?\s*/iu, ''),
            // In the crop's own cell, in prose: not taken apart, and not guessed.
            pests: [],
            doseMin: dose.min,
            doseMax: dose.max,
            doseUnit: dose.unit,
            quarantinePeriodDays: days(cell(column.period)),
            withdrawn: !/^Активен/iu.test(cell(column.status)),
        });
    }
    return {
        entries, skippedRows, unparsedDoses,
        headers: [...header.head, ...header.sub].map((text) => text.replace(/\s+/g, ' ').trim()).filter(Boolean),
        cropIsProse: true,
    };
}
