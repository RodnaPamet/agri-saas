/** A farmer's table into stock, expenses and field details (#3899). */
import { z } from 'zod';

import { CostCategorySchema } from './grain.schemas';
import { ItemCategorySchema } from './catalog.schemas';
import { MAX_MONEY, MAX_STOCK_QUANTITY, MAX_UNIT_COST } from '@/lib/schemas/column-limits';
import { TABLE_KINDS } from '@/lib/tables/columns';
import { TABLE_MAX_COLUMNS } from '@/lib/tables/read-grid';

/** One request saves so many rows, each in a transaction of its own. */
export const TABLE_ROWS_PER_SAVE = 25;

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Said = (max: number) => z.string().trim().min(1).max(max);

/** What the person chose. All of it optional: what is left out is guessed. */
export const TableChoicesSchema = z
    .object({
        kind: z.enum(TABLE_KINDS).optional(),
        /** Field → column. Sent whole; without it the headings are read. */
        columns: z.record(z.string().max(40), z.number().int().min(0).max(TABLE_MAX_COLUMNS - 1)).optional(),
        dayOrder: z.enum(['DMY', 'MDY']).optional(),
        /** For the rows that name none: of a new product, or of the expense. */
        category: z.string().max(40).optional(),
    })
    .strip();
export type TableChoices = z.infer<typeof TableChoicesSchema>;

export const StockRowSchema = z
    .object({
        itemId: z.string().min(1).optional(),
        /** Made once, by name, however many rows name it. */
        newItem: z.object({ name: Said(200), category: ItemCategorySchema }).strip().optional(),
        quantity: z.number().positive().max(MAX_STOCK_QUANTITY),
        unitId: z.string().min(1),
        unitCostAmount: z.number().nonnegative().max(MAX_UNIT_COST).optional(),
        totalCostAmount: z.number().nonnegative().max(MAX_MONEY).optional(),
        supplier: Said(200).optional(),
        lotCode: Said(120).optional(),
        receivedOn: Day.optional(),
        expiresOn: Day.optional(),
    })
    .strip()
    .refine((row) => (row.itemId === undefined) !== (row.newItem === undefined), 'Send itemId or newItem, exactly one of the two.')
    .refine((row) => row.unitCostAmount === undefined || row.totalCostAmount === undefined, 'Send one price, not two.');

export const CostRowSchema = z
    .object({
        category: CostCategorySchema,
        amount: z.number().positive().max(MAX_MONEY),
        incurredOn: Day,
        supplier: Said(200).optional(),
        description: Said(500).optional(),
    })
    .strip();

export const FieldRowSchema = z
    .object({
        parcelId: z.string().min(1),
        displayName: Said(120).optional(),
        cropType: Said(120).optional(),
        landDistrict: Said(200).optional(),
        locality: Said(200).optional(),
        produceStore: Said(200).optional(),
    })
    .strip();

/** Hex of what the row says and where it stands; see `rowKey`. */
const RowKey = z.string().regex(/^table-[0-9a-f]{40}$/);
const rowsOf = <T extends z.ZodTypeAny>(row: T) =>
    z.array(z.object({ key: RowKey, row }).strip()).min(1).max(TABLE_ROWS_PER_SAVE);

export const SaveTableRowsSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('stock'), rows: rowsOf(StockRowSchema) }).strip(),
    z.object({ kind: z.literal('costs'), rows: rowsOf(CostRowSchema) }).strip(),
    z.object({ kind: z.literal('fields'), rows: rowsOf(FieldRowSchema) }).strip(),
]);
export type SaveTableRowsInput = z.infer<typeof SaveTableRowsSchema>;
export type StockRow = z.infer<typeof StockRowSchema>;
export type CostRow = z.infer<typeof CostRowSchema>;
export type FieldRow = z.infer<typeof FieldRowSchema>;
