/**
 * Taking stock movements back when the diary record behind them goes.
 *
 * "What's deleted is deleted" (owner, 2026-10-24) — and the stock a deleted
 * record consumed was, as far as the farm is concerned, never used. The ledger
 * is append-only and hash-chained, so nothing is removed from it: each movement
 * is answered by one more row of the SAME type with the opposite sign.
 *
 * ## Why the type does not change
 *
 * The cost rollups count CONSUMPTION rows only (`COST_BEARING_MOVEMENTS`). An
 * ADJUSTMENT would bring the litres back and leave their cost on the crop. The
 * pair has to net to zero in quantity AND in money, under one type.
 *
 * ## Why it runs BEFORE the entry is deleted
 *
 * The movements are found by `logEntryId`, and it must be one transaction: a
 * delete that failed after the stock came back would leave a farm richer by a
 * spray. Every function here therefore takes the caller's `db` and opens
 * nothing of its own.
 *
 * ## Not gated on the INVENTORY module
 *
 * A farm that switched the module off still has the rows it wrote while it was
 * on. Skipping them would leave the ledger wrong for the day it is switched
 * back.
 *
 * @module usecases/stock-consumption
 */
import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';
import { logEvent } from '../events/audit';
import { InventoryRepository } from '../repositories/InventoryRepository';
import { appendStockTransaction, lockStockLedger } from '@/lib/inventory/stock-ledger';

/**
 * Why a movement was taken back. Stored on the ledger row as a CODE, never a
 * sentence: the row can never be edited, and the lot's page shows it in the
 * reader's language (`inventory.stockReason` in the message files).
 */
export type StockReversalReason =
    /** The whole diary record was deleted. */
    | 'DIARY_RECORD_DELETED'
    /** One parcel was taken out of a record that stays. */
    | 'DIARY_PARCEL_REMOVED';

/**
 * Dedup keys. Keyed on the ORIGINAL movement, so a second call for the same
 * entry finds the first one's rows and adds nothing.
 */
const CONSUMPTION_REVERSAL_PREFIX = 'spray-rev:';
const HARVEST_REVERSAL_PREFIX = 'harvest-rev:';

export interface StockReversalInput {
    logEntryIds: string[];
    reason: StockReversalReason;
}

/** What came back, per lot. Quantities are in the lot's own unit. */
export interface StockReversalResult {
    movements: number;
    lots: Array<{ lotId: string; quantity: number }>;
}

/**
 * Limit for a transaction that may give back a whole treatment's stock.
 *
 * Every movement is its own append, 9 to 20 ms each (2026-12-24, local
 * Postgres): 300 took 3.2 s, 1,000 took 13 s, 3,000 took 59 s. The default of
 * 5 s ends near 450 parcels, and a treatment may hold 10,000. The append also
 * re-sums its lot each time, so the cost per movement grows with the lot's
 * history. This limit therefore reaches about 3,000 movements; past it the
 * delete fails cleanly, with nothing deleted. Going further needs a batched
 * append in the ledger, not a longer wait: the farm's other stock writes queue
 * behind this one.
 */
export const STOCK_REVERSAL_TX = { timeout: 60_000 } as const;

/** The most lots one audit row lists; the counts beside it are always whole. */
const AUDIT_LOT_CAP = 50;

const round = (n: number, scale: number) => Math.round(n * 10 ** scale) / 10 ** scale;

/**
 * Lock everything a delete or a parcel change of one treatment (or activity)
 * will write, and return its journal entries. Call it FIRST in the transaction,
 * and use the entries it returns: they are the whole set.
 *
 * ## Why the lines are locked before the entries are read
 *
 * A line being marked at this moment holds its row until its entry and its
 * movement are committed. Reading the entries without waiting for it misses
 * them, and then the line goes and leaves an entry nobody can reach and stock
 * nobody gets back.
 *
 * ## Why an entry is found by its line OR by the handle
 *
 * A line completed from Задачи gets a group id of its own, so the handle alone
 * misses its entry — the one kind that did move stock. The line alone misses an
 * entry whose line is already gone.
 *
 * The order (lines, tasks, entries, then the farm-wide locks) is the one on
 * `lockStockLedger`.
 */
export async function lockTreatmentRows(
    db: PrismaTx,
    ctx: RequestContext,
    treatment: { taskIds: string[]; treatmentGroupId: string },
): Promise<Array<{ id: string; operationParcelId: string | null }>> {
    const { taskIds, treatmentGroupId } = treatment;
    const lines = await db.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "OperationParcel"
         WHERE "tenantId" = ${ctx.tenantId} AND "taskId" = ANY(${taskIds}::text[])
         ORDER BY "id" FOR UPDATE`;
    await db.$queryRaw`
        SELECT "id" FROM "Task"
         WHERE "tenantId" = ${ctx.tenantId} AND "id" = ANY(${taskIds}::text[])
         ORDER BY "id" FOR UPDATE`;
    return db.$queryRaw<Array<{ id: string; operationParcelId: string | null }>>`
        SELECT "id", "operationParcelId" FROM "LogEntry"
         WHERE "tenantId" = ${ctx.tenantId}
           AND ("operationParcelId" = ANY(${lines.map((l) => l.id)}::text[])
                OR "treatmentGroupId" = ${treatmentGroupId})
         ORDER BY "id" FOR UPDATE`;
}

/**
 * The same for ONE entry: its line, then the entry. False when the entry is
 * gone, because another delete committed while this one waited.
 */
export async function lockEntryRows(
    db: PrismaTx,
    ctx: RequestContext,
    entry: { id: string; operationParcelId: string | null },
): Promise<boolean> {
    if (entry.operationParcelId) {
        await db.$queryRaw`
            SELECT "id" FROM "OperationParcel"
             WHERE "tenantId" = ${ctx.tenantId} AND "id" = ${entry.operationParcelId} FOR UPDATE`;
    }
    const rows = await db.$queryRaw<unknown[]>`
        SELECT "id" FROM "LogEntry"
         WHERE "tenantId" = ${ctx.tenantId} AND "id" = ${entry.id} FOR UPDATE`;
    return rows.length > 0;
}

/** The entries' movements of one type that were not taken back yet, oldest first. */
async function openMovements(
    db: PrismaTx,
    ctx: RequestContext,
    type: 'CONSUMPTION' | 'HARVEST_IN',
    prefix: string,
    logEntryIds: string[],
) {
    if (logEntryIds.length === 0) return [];
    const rows = await db.stockTransaction.findMany({
        where: { tenantId: ctx.tenantId, type, logEntryId: { in: logEntryIds } },
        select: {
            id: true,
            lotId: true,
            quantityDelta: true,
            unitId: true,
            occurredAt: true,
            logEntryId: true,
            costAmount: true,
            costCurrency: true,
            idempotencyKey: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        // guardrail-allow: unbounded — bounded by the entries being deleted; a
        // cut here would leave stock behind with no entry to find it by.
    });
    // A reversal carries its original's entry, so one read holds both halves.
    // A reversal is never itself an original: that would post the use again.
    const keys = new Set(rows.map((r) => r.idempotencyKey));
    return rows.filter((r) => !r.idempotencyKey?.startsWith(prefix) && !keys.has(`${prefix}${r.id}`));
}

function perLot(returned: Array<{ lotId: string; quantity: number }>): StockReversalResult {
    const byLot = new Map<string, number>();
    for (const r of returned) byLot.set(r.lotId, round((byLot.get(r.lotId) ?? 0) + r.quantity, 4));
    return {
        movements: returned.length,
        lots: [...byLot].map(([lotId, quantity]) => ({ lotId, quantity })),
    };
}

/**
 * Give back what these entries consumed: one CONSUMPTION per movement with the
 * quantity and the cost negated, on the same lot, unit, currency and instant.
 *
 * A movement with no recorded cost comes back with none — «без цена» is not 0.
 * One append per movement, each about six queries: the hash chain is a chain,
 * so they cannot be batched.
 */
export async function reverseInputConsumption(
    db: PrismaTx,
    ctx: RequestContext,
    input: StockReversalInput,
): Promise<StockReversalResult> {
    const open = await openMovements(db, ctx, 'CONSUMPTION', CONSUMPTION_REVERSAL_PREFIX, input.logEntryIds);
    const returned: Array<{ lotId: string; quantity: number }> = [];
    for (const original of open) {
        const quantity = -Number(original.quantityDelta);
        const res = await appendStockTransaction(db, ctx, {
            lotId: original.lotId,
            type: 'CONSUMPTION',
            quantityDelta: quantity,
            unitId: original.unitId,
            occurredAt: original.occurredAt,
            logEntryId: original.logEntryId,
            reason: input.reason,
            costAmount: original.costAmount == null ? null : -Number(original.costAmount),
            costCurrency: original.costCurrency,
            idempotencyKey: `${CONSUMPTION_REVERSAL_PREFIX}${original.id}`,
        });
        // Deduplicated: a concurrent delete took it back first.
        if (!res.deduplicated) returned.push({ lotId: original.lotId, quantity });
    }
    return perLot(returned);
}

/**
 * Was this consumption already taken back?
 *
 * `recordInputApplication` keys a spray line's movement on the line, which
 * outlives a deleted entry. Marked again, the same key finds the movement that
 * was returned and would deduct nothing.
 */
export async function isConsumptionReversed(
    db: PrismaTx,
    ctx: RequestContext,
    transactionId: string,
): Promise<boolean> {
    const row = await db.stockTransaction.findFirst({
        where: { tenantId: ctx.tenantId, idempotencyKey: `${CONSUMPTION_REVERSAL_PREFIX}${transactionId}` },
        select: { id: true },
    });
    return row !== null;
}

/**
 * Take back the stock these harvest entries produced: a negative HARVEST_IN on
 * the lot, for what is still ON HAND and never more. Produce already sold or
 * blended left the farm, and its movements stand; driving the lot below zero
 * would only report a fault nobody can fix.
 *
 * A lot that existed only through the harvest is archived once it is empty. One
 * that anything else ever moved stays, with its history, and so does one that
 * another lot was derived from: a trace leaves archived lots out, and that
 * would cut it in the middle.
 */
async function takeBackHarvest(
    db: PrismaTx,
    ctx: RequestContext,
    input: StockReversalInput,
): Promise<StockReversalResult> {
    const open = await openMovements(db, ctx, 'HARVEST_IN', HARVEST_REVERSAL_PREFIX, input.logEntryIds);
    if (open.length === 0) return { movements: 0, lots: [] };

    // The quantity depends on the balance, so nobody may sell from the lot
    // between the read and the append.
    await lockStockLedger(db, ctx);
    const lots = await db.inventoryLot.findMany({
        where: { tenantId: ctx.tenantId, id: { in: [...new Set(open.map((o) => o.lotId))] } },
        select: {
            id: true,
            lotCode: true,
            quantityOnHand: true,
            _count: { select: { transactions: true, linksAsParent: true } },
        },
        // guardrail-allow: unbounded — the lots of the harvests being deleted.
    });
    const lotById = new Map(lots.map((l) => [l.id, l]));
    const onHand = new Map(lots.map((l) => [l.id, Number(l.quantityOnHand)]));

    const returned: Array<{ lotId: string; quantity: number }> = [];
    for (const original of open) {
        const produced = Number(original.quantityDelta);
        const lot = lotById.get(original.lotId);
        if (!lot) continue;
        const quantity = Math.min(produced, Math.max(0, onHand.get(lot.id) ?? 0));
        if (!(quantity > 0)) continue;

        const res = await appendStockTransaction(db, ctx, {
            lotId: original.lotId,
            type: 'HARVEST_IN',
            quantityDelta: -quantity,
            unitId: original.unitId,
            occurredAt: original.occurredAt,
            logEntryId: original.logEntryId,
            reason: input.reason,
            // The share of the value that comes back with the share of the grain.
            costAmount:
                original.costAmount == null
                    ? null
                    : -round((Number(original.costAmount) * quantity) / produced, 2),
            costCurrency: original.costCurrency,
            idempotencyKey: `${HARVEST_REVERSAL_PREFIX}${original.id}`,
        });
        if (res.deduplicated) continue;
        returned.push({ lotId: original.lotId, quantity: -quantity });
        onHand.set(lot.id, Number(res.quantityOnHand));

        // The harvest was the lot's one and only movement before this one.
        if (quantity === produced && lot._count.transactions === 1 && lot._count.linksAsParent === 0) {
            await InventoryRepository.archiveWithdrawnLot(db, ctx, lot);
        }
    }
    return perLot(returned);
}

/**
 * Retract the yield records these entries minted.
 *
 * One harvest typed once becomes stock AND tonnage (`recordYieldFromHarvest`).
 * With the entry gone, a tonnage left behind is production nobody claims, in
 * every yield total and in the bank's figures. A yield typed directly on the
 * yield page has no entry and is never reached from here.
 */
async function retractMintedYields(db: PrismaTx, ctx: RequestContext, logEntryIds: string[]): Promise<number> {
    if (logEntryIds.length === 0) return 0;
    const res = await db.yieldRecord.updateMany({
        where: { tenantId: ctx.tenantId, logEntryId: { in: logEntryIds }, deletedAt: null },
        data: { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null },
    });
    return res.count;
}

/**
 * Undo everything these entries did outside the diary. EVERY path that deletes
 * a LogEntry locks its rows (`lockTreatmentRows`, `lockEntryRows`) and calls
 * this before the entry goes, in the transaction that deletes it:
 *
 *   • `deleteLogEntry`          (journal.ts)
 *   • `deleteDiaryTreatment`    (diary-treatment.ts)
 *   • `correctDiaryTreatment`   (diary-treatment.ts, a dropped parcel)
 *   • `correctFarmActivity`     (farm-activity-correction.ts, a dropped parcel)
 *
 * `tests/guards/log-entry-delete-returns-stock.test.ts` holds that list to the
 * code. No foreign key does it any more: an entry deleted without this call
 * leaves its stock deducted with nothing on the farm to say why.
 *
 * One audit row for the whole deletion, and none when nothing moved.
 */
export async function undoEntryEffects(
    db: PrismaTx,
    ctx: RequestContext,
    input: StockReversalInput & {
        /** What the farmer deleted or corrected, for the audit row. */
        subject: { entityType: 'LogEntry' | 'TreatmentGroup'; entityId: string };
    },
): Promise<{ consumption: StockReversalResult; harvest: StockReversalResult; yieldRecords: number }> {
    const consumption = await reverseInputConsumption(db, ctx, input);
    const harvest = await takeBackHarvest(db, ctx, input);
    const yieldRecords = await retractMintedYields(db, ctx, input.logEntryIds);

    if (consumption.movements + harvest.movements + yieldRecords > 0) {
        const parts = [
            ...(consumption.movements > 0 ? [`${consumption.movements} consumption(s) returned to stock`] : []),
            ...(harvest.movements > 0 ? [`${harvest.movements} harvest lot(s) taken back`] : []),
            ...(yieldRecords > 0 ? [`${yieldRecords} yield record(s) retracted`] : []),
        ];
        await logEvent(db, ctx, {
            action: 'STOCK_RETURNED',
            entityType: input.subject.entityType,
            entityId: input.subject.entityId,
            details: `Diary record removed: ${parts.join(', ')}`,
            detailsJson: {
                category: 'custom',
                summary: `Diary record removed: ${parts.join(', ')}`,
                data: {
                    reason: input.reason,
                    consumptionMovements: consumption.movements,
                    harvestMovements: harvest.movements,
                    yieldRecords,
                    // Signed as the lot moved: + came back, − a harvest taken out.
                    lots: [...consumption.lots, ...harvest.lots].slice(0, AUDIT_LOT_CAP),
                },
            },
        });
    }
    return { consumption, harvest, yieldRecords };
}
