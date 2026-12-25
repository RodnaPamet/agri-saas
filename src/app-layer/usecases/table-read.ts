/**
 * A farmer's table into rows ready to save (#3899): stock, expenses or the
 * details of fields the farm already has.
 *
 * Nothing is stored and nothing goes to an AI. The file is read, the columns
 * are guessed from their headings, every row is checked against the farm, and
 * the answer says what would be saved and what is wrong. When the person
 * changes a choice the same file is sent again with it; the rows are saved
 * through `table-save`.
 *
 * A row is never repaired silently: what cannot be read is a problem beside it,
 * and such a row has no `row` to send.
 *
 * @module app-layer/usecases/table-read
 */
import { createHash } from 'crypto';

import { assertCanWrite } from '@/app-layer/policies/common';
import type { CostRow, FieldRow, StockRow, TableChoices } from '@/app-layer/schemas/table.schemas';
import { CostRowSchema, FieldRowSchema, StockRowSchema } from '@/app-layer/schemas/table.schemas';
import type { RequestContext } from '@/app-layer/types';
import { alreadyInCosts } from '@/app-layer/usecases/already-in-costs';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { normalizeCadastreIdentifier } from '@/lib/cadastre/identifier';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runInTenantContext } from '@/lib/db-context';
import { cropPickerValueFor } from '@/lib/grain/crop-picker';
import { normalizeCommodity } from '@/lib/market/commodity-vocabulary';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { costCategoryNamed, PRODUCT_CATEGORIES, productCategoryNamed } from '@/lib/tables/categories';
import {
    dayOrderOf,
    decimalOf,
    namesOtherCurrency,
    readDay,
    readMoney,
    readNumber,
    readUnit,
    splitUnit,
    type DayOrder,
    type Decimal,
} from '@/lib/tables/cells';
import {
    guessColumns,
    guessKind,
    headerRowOf,
    isTotalRow,
    REQUIRED_FIELDS,
    TABLE_FIELDS,
    withoutPersonalNumbers,
    type ColumnMap,
    type TableKind,
} from '@/lib/tables/columns';
import { readGrid, TABLE_MAX_ROWS, type Cell, type Grid } from '@/lib/tables/read-grid';
import { canConvert } from '@/lib/units/unit-conversion';
import { scanOrRefuse } from '@/lib/upload/ingest';
import { codedClientError } from '@/lib/errors/types';

/** Why a row cannot be saved. Worded by the client. */
export const ROW_PROBLEMS = [
    'PRODUCT_MISSING', 'PRODUCT_CATEGORY_MISSING', 'PRODUCT_IS_NEW_PESTICIDE', 'QUANTITY_UNREADABLE', 'QUANTITY_UNCLEAR',
    'QUANTITY_ZERO', 'UNIT_MISSING', 'UNIT_UNKNOWN', 'UNIT_NOT_CONVERTIBLE', 'PRICE_UNREADABLE', 'PRICE_UNCLEAR',
    'PRICE_NOT_IN_EURO', 'PRICES_DISAGREE', 'DAY_MISSING', 'DAY_UNREADABLE', 'DAY_ORDER_UNCLEAR', 'DAY_IN_FUTURE',
    'CATEGORY_MISSING', 'AMOUNT_MISSING', 'FIELD_MISSING', 'FIELD_UNKNOWN', 'FIELD_NOT_ONE', 'FIELD_TWICE', 'TOO_LONG_OR_TOO_LARGE',
] as const;
export type RowProblem = (typeof ROW_PROBLEMS)[number];
/** Worth a look, and no obstacle. */
export const ROW_HINTS = ['NEW_PRODUCT', 'IN_COSTS', 'NOTHING_CHANGES'] as const;
export type RowHint = (typeof ROW_HINTS)[number];

export interface TableRow {
    /** The row's number in the person's own program. */
    line: number;
    /** What was understood of each chosen column; as written where it was not. */
    values: Record<string, string | number>;
    problems: RowProblem[];
    hint: RowHint | null;
    /** Sent back as it is to `table-save`. Null while there is a problem or nothing to change. */
    save: { key: string; row: StockRow | CostRow | FieldRow } | null;
}

export interface TableRead {
    kind: TableKind;
    headings: string[];
    columns: ColumnMap;
    /** Fields without which no row can be saved, and no column was found for them. */
    missing: string[];
    /** What the person has to say before the rows are complete. */
    asks: Array<'DAY_ORDER' | 'CATEGORY'>;
    dayOrder: DayOrder | null;
    rows: TableRow[];
    leftOut: { totalRows: number; personalColumns: number; personalCells: number };
}

export async function readTable(ctx: RequestContext, bytes: Buffer, choices: TableChoices): Promise<TableRead> {
    assertCanWrite(ctx);
    // Before anything here opens it: a workbook is an archive somebody else made.
    await scanOrRefuse(bytes, { component: 'table-read', subjectId: ctx.tenantId, exposure: 'private' });
    const raw = await readGrid(bytes);
    const header = headerRowOf(raw.rows);
    // First of all: nothing below, and no answer, may see an ЕГН.
    const { grid, droppedColumns, blankedCells } = withoutPersonalNumbers(raw, header);
    const headings = (grid.rows[header] ?? []).map(String);
    const kind = choices.kind ?? guessKind(headings);
    if (kind === 'stock') await assertModuleEnabled(ctx, 'INVENTORY');
    if (kind === 'costs') await assertModuleEnabled(ctx, 'GRAIN');

    const columns = chosenColumns(kind, choices.columns, headings);
    const all = grid.rows.map((cells, i) => ({ cells, line: grid.lines[i] })).slice(header + 1);
    const body = all.filter(({ cells }) => !isTotalRow(cells));
    if (body.length > TABLE_MAX_ROWS) {
        throw codedClientError(413, 'TABLE_TOO_LONG', `A table of at most ${TABLE_MAX_ROWS} rows can be read.`, { limit: TABLE_MAX_ROWS });
    }

    const sheet = new Sheet(grid, headings, columns, body, choices);
    const read = await { stock: stockRows, costs: costRows, fields: fieldRows }[kind](ctx, sheet);
    const file = createHash('sha256').update(bytes).digest('hex');
    const rows = read.map(({ row, says = row, ...said }, i): TableRow => {
        const line = body[i].line;
        // A value longer or larger than its column is the one thing left.
        const problems = [...new Set(said.problems)];
        const checked = row && problems.length === 0 ? SCHEMAS[kind].safeParse(row) : null;
        if (checked && !checked.success) problems.push('TOO_LONG_OR_TOO_LARGE');
        return {
            line,
            values: said.values,
            problems,
            hint: said.hint ?? null,
            save: checked?.success ? { key: rowKey(file, line, kind, says), row: checked.data } : null,
        };
    });
    const has = (problem: RowProblem) => rows.some((row) => row.problems.includes(problem));
    return {
        kind,
        headings,
        columns,
        missing: missingFields(kind, columns),
        asks: [
            ...(has('DAY_ORDER_UNCLEAR') || (sheet.askedForDayOrder && choices.dayOrder) ? (['DAY_ORDER'] as const) : []),
            ...(has('CATEGORY_MISSING') || has('PRODUCT_CATEGORY_MISSING') || choices.category ? (['CATEGORY'] as const) : []),
        ],
        dayOrder: sheet.dayOrder,
        rows,
        leftOut: { totalRows: all.length - body.length, personalColumns: droppedColumns, personalCells: blankedCells },
    };
}

const SCHEMAS = { stock: StockRowSchema, costs: CostRowSchema, fields: FieldRowSchema };

/**
 * The same row of the same file, read the same way, always has the same key,
 * so a lost answer and a file read again tomorrow never double it. Read another
 * way it is another record: a wrong column that was put right has to be savable.
 *
 * `says` is what the FILE says and never what the farm has by now: the first
 * save makes the new product, and the second reading finds it.
 */
function rowKey(file: string, line: number, kind: TableKind, says: unknown): string {
    return `table-${createHash('sha256').update(JSON.stringify([file, line, kind, says])).digest('hex').slice(0, 40)}`;
}

function chosenColumns(kind: TableKind, chosen: Record<string, number> | undefined, headings: readonly string[]): ColumnMap {
    if (!chosen) return guessColumns(kind, headings);
    const known = Object.keys(TABLE_FIELDS[kind]);
    return Object.fromEntries(Object.entries(chosen).filter(([field, at]) => known.includes(field) && at < headings.length));
}

function missingFields(kind: TableKind, columns: ColumnMap): string[] {
    if (kind === 'fields') return 'field' in columns || 'cadastralId' in columns ? [] : ['field'];
    return REQUIRED_FIELDS[kind].filter((field) => !(field in columns));
}

/** The table as the readers of each kind ask for it. */
class Sheet {
    readonly dayOrder: DayOrder | null;
    /** The days in it can be read two ways. */
    readonly askedForDayOrder: boolean;
    readonly category: string | undefined;
    private readonly decimals = new Map<string, Decimal | null>();

    constructor(
        private readonly grid: Grid,
        private readonly headings: readonly string[],
        private readonly columns: ColumnMap,
        readonly body: ReadonlyArray<{ cells: Cell[]; line: number }>,
        choices: TableChoices,
    ) {
        const days = ['day', 'receivedOn', 'expiresOn'].flatMap((field) => this.column(field));
        const written = dayOrderOf(days);
        this.askedForDayOrder = written === null && days.some((cell) => 'problem' in readDay(cell, null) && 'day' in readDay(cell, 'DMY'));
        this.dayOrder = written ?? choices.dayOrder ?? null;
        this.category = choices.category;
    }

    has = (field: string) => field in this.columns;
    heading = (field: string) => (this.has(field) ? this.headings[this.columns[field]] : '');
    cell = (cells: readonly Cell[], field: string): Cell => (this.has(field) ? cells[this.columns[field]] : '');
    text = (cells: readonly Cell[], field: string) => sanitizePlainText(String(this.cell(cells, field))).trim();

    /** What the file, the column or the other figures write a decimal with. */
    decimal(field: string): Decimal | null {
        if (!this.decimals.has(field)) {
            const figures = ['quantity', 'unitPrice', 'totalPrice', 'amount'].flatMap((name) => this.column(name));
            this.decimals.set(field, this.grid.decimal ?? decimalOf(this.column(field)) ?? decimalOf(figures));
        }
        return this.decimals.get(field) ?? null;
    }

    /** The chosen columns, as written. */
    written(cells: readonly Cell[]): Record<string, string | number> {
        return Object.fromEntries(Object.keys(this.columns).flatMap((field) => (this.cell(cells, field) === '' ? [] : [[field, this.cell(cells, field)]])));
    }

    private column(field: string): Cell[] {
        return this.has(field) ? this.body.map(({ cells }) => cells[this.columns[field]]) : [];
    }
}

interface RowRead {
    values: Record<string, string | number>;
    problems: RowProblem[];
    hint?: RowHint | null;
    row: object | null;
    /** What the key is made of, when it is not `row` itself. */
    says?: object;
}

const plainName = (name: string) => name.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Name → every record called so: two fields can share a name, and then none is chosen. */
function byName<T>(records: readonly T[], names: (record: T) => Array<string | null>): Map<string, T[]> {
    const map = new Map<string, T[]>();
    for (const record of records) {
        for (const name of new Set(names(record).map((n) => plainName(n ?? '')))) {
            if (name) map.set(name, [...(map.get(name) ?? []), record]);
        }
    }
    return map;
}

function dayInto(values: RowRead['values'], problems: RowProblem[], field: string, cell: Cell, order: DayOrder | null): string | undefined {
    if (cell === '') return undefined;
    const read = readDay(cell, order);
    if ('day' in read) {
        values[field] = read.day;
        return read.day;
    }
    problems.push(read.problem === 'order' ? 'DAY_ORDER_UNCLEAR' : 'DAY_UNREADABLE');
    return undefined;
}

function moneyInto(values: RowRead['values'], problems: RowProblem[], field: string, cell: Cell, sheet: Sheet): number | undefined {
    if (cell === '') return undefined;
    const read = namesOtherCurrency(sheet.heading(field)) ? ({ problem: 'currency' } as const) : readMoney(cell, sheet.decimal(field));
    if ('value' in read) {
        values[field] = read.value;
        return read.value;
    }
    problems.push(({ currency: 'PRICE_NOT_IN_EURO', unclear: 'PRICE_UNCLEAR', unreadable: 'PRICE_UNREADABLE' } as const)[read.problem]);
    return undefined;
}

// ─── Stock ─────────────────────────────────────────────────────────

/** Far over any farm's catalogue; the read is bounded all the same. */
const CATALOGUE_MAX = 10_000;
/** Cents lost in rounding a price per unit; more than that is another column. */
const PRICE_TOLERANCE = 0.02;

async function stockRows(ctx: RequestContext, sheet: Sheet): Promise<RowRead[]> {
    const [items, units] = await runInTenantContext(ctx, (db) =>
        Promise.all([
            db.item.findMany({
                where: { tenantId: ctx.tenantId, deletedAt: null, category: { not: 'HARVESTED_PRODUCE' } },
                select: { id: true, name: true, defaultUnit: { select: { id: true, key: true } } },
                take: CATALOGUE_MAX,
            }),
            db.unit.findMany({ select: { id: true, key: true } }),
        ]),
    );
    const known = byName(items, (item) => [item.name]);
    const unitIds = new Map(units.map((unit) => [unit.key, unit.id]));
    const chosen = PRODUCT_CATEGORIES.find((category) => category === sheet.category);
    const headingUnit = unitIn(sheet.heading('quantity'));
    const today = dayKeyInTz(new Date(), FARM_TIME_ZONE);

    return sheet.body.map(({ cells }) => {
        const values = sheet.written(cells);
        const problems: RowProblem[] = [];
        const name = sheet.text(cells, 'product');
        if (!name) problems.push('PRODUCT_MISSING');
        // «Урея 46» and «Урея-46» can be two products: the one written the same comes first.
        const alike = known.get(plainName(name)) ?? [];
        const item = alike.find((one) => one.name.toLowerCase() === name.toLowerCase()) ?? alike[0];

        const { amount, unit: besideFigure } = splitUnit(sheet.cell(cells, 'quantity'));
        const quantity = readNumber(amount, sheet.decimal('quantity'));
        if ('problem' in quantity) problems.push(quantity.problem === 'unclear' ? 'QUANTITY_UNCLEAR' : 'QUANTITY_UNREADABLE');
        else if (quantity.value === 0) problems.push('QUANTITY_ZERO');
        else values.quantity = quantity.value;

        const unitText = sheet.text(cells, 'unit');
        const unitKey = unitText ? readUnit(unitText) : (besideFigure ?? headingUnit ?? item?.defaultUnit.key ?? null);
        if (unitText && !unitKey) problems.push('UNIT_UNKNOWN');
        else if (!unitKey) problems.push('UNIT_MISSING');
        else if (item && unitKey !== item.defaultUnit.key && !canConvert(unitKey, item.defaultUnit.key)) problems.push('UNIT_NOT_CONVERTIBLE');
        if (unitKey) values.unit = unitKey;

        const unitCost = moneyInto(values, problems, 'unitPrice', sheet.cell(cells, 'unitPrice'), sheet);
        const total = moneyInto(values, problems, 'totalPrice', sheet.cell(cells, 'totalPrice'), sheet);
        if (unitCost !== undefined && total !== undefined && 'value' in quantity) {
            const reckoned = unitCost * quantity.value;
            if (Math.abs(reckoned - total) > Math.max(0.05, total * PRICE_TOLERANCE)) problems.push('PRICES_DISAGREE');
        }

        const receivedOn = dayInto(values, problems, 'receivedOn', sheet.cell(cells, 'receivedOn'), sheet.dayOrder);
        if (receivedOn && receivedOn > today) problems.push('DAY_IN_FUTURE');
        const expiresOn = dayInto(values, problems, 'expiresOn', sheet.cell(cells, 'expiresOn'), sheet.dayOrder);

        const category = item ? null : (productCategoryNamed(sheet.text(cells, 'category')) ?? chosen ?? null);
        if (name && !item) {
            if (category === null) problems.push('PRODUCT_CATEGORY_MISSING');
            // It needs a registration number and a quarantine period, which the ДНЕВНИК prints.
            else if (category === 'PESTICIDE') problems.push('PRODUCT_IS_NEW_PESTICIDE');
            else values.category = category;
        }
        const delivered = {
            quantity: 'value' in quantity ? quantity.value : 0,
            unitId: unitIds.get(unitKey ?? '') ?? '',
            ...(total !== undefined ? { totalCostAmount: total } : unitCost !== undefined ? { unitCostAmount: unitCost } : {}),
            ...(sheet.text(cells, 'supplier') ? { supplier: sheet.text(cells, 'supplier') } : {}),
            ...(sheet.text(cells, 'lot') ? { lotCode: sheet.text(cells, 'lot') } : {}),
            ...(receivedOn ? { receivedOn } : {}),
            ...(expiresOn ? { expiresOn } : {}),
        };
        return {
            values,
            problems,
            hint: name && !item ? 'NEW_PRODUCT' : null,
            row: { ...(item ? { itemId: item.id } : { newItem: { name, category } }), ...delivered },
            says: { product: plainName(name), ...delivered },
        };
    });
}

/** «Количество (кг)», «Кол., л». */
function unitIn(heading: string): string | null {
    return heading.split(/[^\p{L}.]+/u).slice(1).map(readUnit).find((unit) => unit !== null) ?? null;
}

// ─── Expenses ──────────────────────────────────────────────────────

async function costRows(ctx: RequestContext, sheet: Sheet): Promise<RowRead[]> {
    const chosen = sheet.category ? costCategoryNamed(sheet.category) : null;
    const rows = sheet.body.map(({ cells }) => {
        const values = sheet.written(cells);
        const problems: RowProblem[] = [];
        const day = dayInto(values, problems, 'day', sheet.cell(cells, 'day'), sheet.dayOrder);
        if (sheet.cell(cells, 'day') === '') problems.push('DAY_MISSING');
        const amount = moneyInto(values, problems, 'amount', sheet.cell(cells, 'amount'), sheet);
        if (sheet.cell(cells, 'amount') === '' || amount === 0) problems.push('AMOUNT_MISSING');
        const category =
            costCategoryNamed(sheet.text(cells, 'category')) ?? costCategoryNamed(sheet.text(cells, 'description')) ?? chosen;
        if (!category) problems.push('CATEGORY_MISSING');
        else values.category = category;
        return {
            values,
            problems,
            row: {
                category,
                amount,
                incurredOn: day,
                ...(sheet.text(cells, 'supplier') ? { supplier: sheet.text(cells, 'supplier') } : {}),
                ...(sheet.text(cells, 'description') ? { description: sheet.text(cells, 'description') } : {}),
            },
        };
    });
    const there = new Set(await alreadyInCosts(ctx, rows.map(({ row }) => ({ day: row.incurredOn, total: row.amount }))));
    return rows.map((row, i) => ({ ...row, hint: there.has(i) ? 'IN_COSTS' : null }));
}

// ─── Fields ────────────────────────────────────────────────────────

/** The largest import there is (`MAX_PARCEL_COUNT`). */
const PARCELS_MAX = 10_000;

/**
 * Details of fields the farm has: no field is made here, since a field is its
 * shape on the map, and its area comes from that shape. An empty cell leaves
 * what is recorded.
 */
async function fieldRows(ctx: RequestContext, sheet: Sheet): Promise<RowRead[]> {
    const parcels = await runInTenantContext(ctx, (db) =>
        db.parcel.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null, location: { deletedAt: null } },
            select: {
                id: true, name: true, displayName: true, cadastralId: true, cropType: true,
                landDistrict: true, locality: true, produceStore: true,
            },
            take: PARCELS_MAX,
        }),
    );
    const named = byName(parcels, (parcel) => [parcel.name, parcel.displayName]);
    const registered = new Map<string, typeof parcels>();
    for (const parcel of parcels) {
        if (parcel.cadastralId) registered.set(parcel.cadastralId, [...(registered.get(parcel.cadastralId) ?? []), parcel]);
    }
    const seen = new Set<string>();

    return sheet.body.map(({ cells }) => {
        const values = sheet.written(cells);
        const problems: RowProblem[] = [];
        const name = sheet.text(cells, 'field');
        const number = normalizeCadastreIdentifier(sheet.text(cells, 'cadastralId'));
        const found = (number && registered.get(number)) || named.get(plainName(name)) || [];
        if (!name && !number) problems.push('FIELD_MISSING');
        else if (found.length === 0) problems.push('FIELD_UNKNOWN');
        else if (found.length > 1) problems.push('FIELD_NOT_ONE');
        const parcel = found.length === 1 ? found[0] : null;
        if (!parcel) return { values, problems, row: null };
        if (seen.has(parcel.id)) problems.push('FIELD_TWICE');
        seen.add(parcel.id);
        values.field = parcel.displayName ?? parcel.name;

        const crop = sheet.text(cells, 'crop');
        const said = {
            displayName: sheet.text(cells, 'nickname'),
            // As the crop picker stores it, so «пшеница» in a table and Wheat on the map are one crop.
            cropType: cropPickerValueFor(normalizeCommodity(crop)) || crop,
            landDistrict: sheet.text(cells, 'landDistrict'),
            locality: sheet.text(cells, 'locality'),
            produceStore: sheet.text(cells, 'store'),
        };
        const changes = Object.fromEntries(
            Object.entries(said).filter(([field, value]) => value !== '' && value !== (parcel[field as keyof typeof said] ?? '')),
        );
        const changed = Object.keys(changes).length > 0;
        return { values, problems, hint: changed ? null : 'NOTHING_CHANGES', row: changed ? { parcelId: parcel.id, ...changes } : null };
    });
}
