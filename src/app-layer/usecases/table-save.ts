/**
 * The rows of a table that a person checked, saved (#3899).
 *
 * Each row goes through the write its own form uses, in its own transaction,
 * so one bad row costs itself and not the others. The answer has one line for
 * each. A fault that is not a refusal stops the request: the same rows are sent
 * again, and what was saved the first time answers `already`.
 *
 * @module app-layer/usecases/table-save
 */
import { assertCanWrite } from '@/app-layer/policies/common';
import type { CostRow, FieldRow, SaveTableRowsInput, StockRow } from '@/app-layer/schemas/table.schemas';
import type { RequestContext } from '@/app-layer/types';
import { createItem } from '@/app-layer/usecases/catalog';
import { createCostEntry } from '@/app-layer/usecases/cost-entry';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { updateParcel } from '@/app-layer/usecases/parcel';
import { receiveDelivery } from '@/app-layer/usecases/stock-receipt';
import { runInTenantContext } from '@/lib/db-context';
import { AppError } from '@/lib/errors/types';

export interface SavedTableRow {
    key: string;
    /** `already`: this very row was saved before, by an earlier try or an earlier reading of the file. */
    result: 'saved' | 'already' | 'refused';
    /** Why it was refused, as every other refusal says it. */
    code?: string;
}

export async function saveTableRows(ctx: RequestContext, input: SaveTableRowsInput): Promise<{ rows: SavedTableRow[] }> {
    assertCanWrite(ctx);
    if (input.kind === 'stock') await assertModuleEnabled(ctx, 'INVENTORY');
    if (input.kind === 'costs') await assertModuleEnabled(ctx, 'GRAIN');

    const before = await savedBefore(ctx, input);
    const rows: SavedTableRow[] = [];
    // One after another: the stock ledger is locked by each of them.
    for (const { key, row } of input.rows) {
        if (before.has(key)) {
            rows.push({ key, result: 'already' });
            continue;
        }
        try {
            if (input.kind === 'stock') await saveStock(ctx, row as StockRow, key);
            else if (input.kind === 'costs') await saveCost(ctx, row as CostRow, key);
            else await saveField(ctx, row as FieldRow);
            rows.push({ key, result: 'saved' });
        } catch (error) {
            if (!(error instanceof AppError) || error.status >= 500) throw error;
            rows.push({ key, result: 'refused', code: error.code });
        }
    }
    return { rows };
}

async function savedBefore(ctx: RequestContext, input: SaveTableRowsInput): Promise<Set<string>> {
    // A field given the same details twice is the same field.
    if (input.kind === 'fields') return new Set();
    const where = { tenantId: ctx.tenantId, clientMutationId: { in: input.rows.map(({ key }) => key) } };
    const select = { clientMutationId: true } as const;
    const found = await runInTenantContext(ctx, (db) =>
        input.kind === 'stock'
            ? db.inventoryLot.findMany({ where, select, take: input.rows.length })
            : db.costEntry.findMany({ where, select, take: input.rows.length }),
    );
    return new Set(found.flatMap((record) => record.clientMutationId ?? []));
}

/** Noon, so that the day is the same one in Bulgaria and in UTC. */
const noon = (day: string) => `${day}T12:00:00.000Z`;

async function saveStock(ctx: RequestContext, row: StockRow, key: string) {
    const itemId = row.itemId ?? (await productNamed(ctx, row));
    await receiveDelivery(
        ctx,
        {
            itemId,
            quantity: row.quantity,
            unitId: row.unitId,
            unitCostAmount: row.unitCostAmount,
            totalCostAmount: row.totalCostAmount,
            supplier: row.supplier,
            lotCode: row.lotCode,
            receivedAt: row.receivedOn ? noon(row.receivedOn) : undefined,
            expiresAt: row.expiresOn ? noon(row.expiresOn) : undefined,
        },
        key,
    );
}

/** The new product, made by the first row that names it. */
async function productNamed(ctx: RequestContext, row: StockRow): Promise<string> {
    const { name, category } = row.newItem!;
    const there = await runInTenantContext(ctx, (db) =>
        db.item.findFirst({
            where: { tenantId: ctx.tenantId, deletedAt: null, name: { equals: name, mode: 'insensitive' } },
            select: { id: true },
        }),
    );
    return there?.id ?? (await createItem(ctx, { name, category, defaultUnitId: row.unitId })).id;
}

async function saveCost(ctx: RequestContext, row: CostRow, key: string) {
    // For the whole farm, as an expense typed with no crop and no field is.
    await createCostEntry(ctx, { ...row, currency: 'EUR' }, key);
}

async function saveField(ctx: RequestContext, { parcelId, ...details }: FieldRow) {
    await updateParcel(ctx, parcelId, details);
}
