/** A farmer's table into stock, expenses and field details (#3899). */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import {
    CostRowSchema,
    FieldRowSchema,
    SaveTableRowsSchema,
    StockRowSchema,
    TABLE_ROWS_PER_SAVE,
    TableChoicesSchema,
} from '@/app-layer/schemas/table.schemas';
import { ROW_HINTS, ROW_PROBLEMS } from '@/app-layer/usecases/table-read';
import { TABLE_KINDS } from '@/lib/tables/columns';
import { TABLE_MAX_COLUMNS, TABLE_MAX_ROWS } from '@/lib/tables/read-grid';
import { codedErrorResponses, op, UPLOAD_BODY_LIMIT_413, UPLOAD_LENGTH_REQUIRED_411 } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

const TableRowSchema = z
    .object({
        line: z.number().int().openapi({ description: 'The number of the row in the person\'s own program.' }),
        values: z.record(z.string(), z.union([z.string(), z.number()])).openapi({
            description: 'By field: what was understood (days as `YYYY-MM-DD`, figures as numbers), or the cell as written where it was not.',
        }),
        problems: z.array(z.enum(ROW_PROBLEMS)).openapi({ description: 'Why it cannot be saved; the client words them.' }),
        hint: z.enum(ROW_HINTS).nullable().openapi({
            description: '`IN_COSTS`: an expense of the same total on the same day is recorded already; offer the row switched off.',
        }),
        save: z
            .object({ key: z.string(), row: z.union([StockRowSchema, CostRowSchema, FieldRowSchema]) })
            .nullable()
            .openapi({ description: 'Send it back as it is to `/tables/save`. Null when there is a problem, or nothing to change.' }),
    })
    .openapi('TableRow');

export const TableReadSchema = z
    .object({
        kind: z.enum(TABLE_KINDS),
        headings: z.array(z.string()),
        columns: z.record(z.string(), z.number().int()).openapi({ description: 'Field → position in `headings`. Change it and send the file again.' }),
        missing: z.array(z.string()).openapi({ description: 'Fields no row can be saved without, and for which no column was found.' }),
        asks: z.array(z.enum(['DAY_ORDER', 'CATEGORY'])).openapi({
            description: '`DAY_ORDER`: 05/06 can be May or June. `CATEGORY`: some rows name none. Answer in `choices`.',
        }),
        dayOrder: z.enum(['DMY', 'MDY']).nullable(),
        rows: z.array(TableRowSchema),
        leftOut: z
            .object({ totalRows: z.number().int(), personalColumns: z.number().int(), personalCells: z.number().int() })
            .openapi({ description: 'Rows of totals; columns and cells with an ЕГН, which are not in this answer either.' }),
    })
    .openapi('TableRead');

const SavedRowsSchema = z
    .object({
        rows: z.array(
            z
                .object({
                    key: z.string(),
                    result: z.enum(['saved', 'already', 'refused']).openapi({
                        description: '`already`: this very row was saved by an earlier try, or by an earlier reading of the same file.',
                    }),
                    code: z.string().optional().openapi({ description: 'With `refused`: the code its own form would be refused with.' }),
                })
                .openapi('SavedTableRow'),
        ),
    })
    .openapi('SavedTableRows');

export function registerTablePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/tables/read',
        operationId: 'readTable',
        summary: 'Read a table into rows ready to save',
        description:
            `Send ONE .xlsx or .csv file of at most 5 MB, ${TABLE_MAX_ROWS} rows and ${TABLE_MAX_COLUMNS} columns; the first sheet is read.\n\n`
            + '**Nothing is stored and no AI reads it.** The columns are guessed from their headings. To change a guess, send the same '
            + 'file again with `choices`, a JSON text (`TableChoices`).\n\n'
            + 'Only euro. A table never makes a field: `fields` changes the details of fields the farm has, and an empty cell leaves '
            + 'what is recorded.\n\n'
            + 'Requires the right to write, and the INVENTORY module for `stock` or GRAIN for `costs`.',
        tags: ['Tables'],
        params: TenantParams,
        bodyContentType: 'multipart/form-data',
        body: z
            .object({
                file: z.string().openapi({ format: 'binary' }),
                choices: z.string().optional().openapi({ description: 'JSON of `TableChoices`.' }),
            })
            .openapi('TableReadRequest'),
        success: { status: 200, description: 'The rows, none of them saved.', schema: TableReadSchema },
        extraResponses: codedErrorResponses({
            400: '`FILE_EMPTY`, `FILE_TOO_LARGE`, `TABLE_NOT_READABLE` (also an old .xls), `TABLE_EMPTY`, or `INVALID_BODY`.',
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: `${UPLOAD_BODY_LIMIT_413} \`TABLE_TOO_LONG\`, \`TABLE_TOO_WIDE\` — refused whole, never cut.`,
        }),
    });
    registry.register('TableChoices', TableChoicesSchema.openapi('TableChoices'));

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/tables/save',
        operationId: 'saveTableRows',
        summary: 'Save checked rows of a table',
        description:
            `At most ${TABLE_ROWS_PER_SAVE} rows, each as \`/tables/read\` gave it in \`save\`. Each is saved on its own, by the rules of its own `
            + 'form, so one refusal costs one row.\n\n'
            + 'The key of a row is made from the file and from what the row says. Sending it again, or reading the same file again '
            + 'tomorrow, answers `already` and records nothing twice.',
        tags: ['Tables'],
        params: TenantParams,
        body: SaveTableRowsSchema.openapi('SaveTableRowsRequest'),
        success: { status: 200, description: 'One answer for each row, in the order they were sent.', schema: SavedRowsSchema },
        extraResponses: codedErrorResponses({ 400: 'The rows are not as `/tables/read` gave them.' }),
    });
}
