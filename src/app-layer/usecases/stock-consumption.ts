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
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { logEvent } from '../events/audit';
import { InventoryRepository } from '../repositories/InventoryRepository';
import {
    appendStockTransaction,
    appendStockTransactions,
    lockStockLedger,
    type StockBatchInput,
} from '@/lib/inventory/stock-ledger';
import type { StockNote } from './stock-use-sync';

/**
 * Why a movement was taken back. Stored on the ledger row as a CODE, never a
 * sentence: the row can never be edited, and the lot's page shows it in the
 * reader's language (`inventory.stockReason` in the message files).
 */
export type StockReversalReason =
    /** The whole diary record was deleted. */
    | 'DIARY_RECORD_DELETED'
    /** One parcel was taken out of a record that stays. */
    | 'DIARY_PARCEL_REMOVED'
    /** The record stays, with another product, dose, area or day. */
    | 'USE_CORRECTED'
    /** The parcel was marked as not done. */
    | 'USE_UNMARKED'
    /** The whole task was deleted. */
    | 'TASK_DELETED';

/**
 * Dedup keys. Keyed on the ORIGINAL movement, so a second call for the same
 * entry finds the first one's rows and adds nothing.
 */
const CONSUMPTION_REVERSAL_PREFIX = 'spray-rev:';
const HARVEST_REVERSAL_PREFIX = 'harvest-rev:';
const COUNT_STANDS_PREFIX = 'count-stands:';

export interface StockReversalInput {
    logEntryIds: string[];
    /**
     * The operation lines behind the entries. Only they can find what was used
     * while the farm's journal was switched off, when there was no entry.
     */
    lineIds?: string[];
    reason: StockReversalReason;
}

/**
 * On an ADJUSTMENT: the record of a use from before the farm's count changed,
 * and the count, which already knew what was really there, stands.
 */
export const COUNT_STANDS = 'COUNT_STANDS';

/** What came back, per lot. Quantities are in the lot's own unit. */
export interface StockReversalResult {
    movements: number;
    lots: Array<{ lotId: string; quantity: number }>;
}

/**
 * Limit for a transaction that may give back a whole treatment's stock.
 *
 * The ledger itself is quick: one batch, 2,500 rows in 0.7 s (2026-12-24, local
 * Postgres). A treatment may hold 10,000 parcels though, and the default of 5 s
 * also has to cover its lines, its entries and the wait for the ledger's lock.
 */
export const STOCK_REVERSAL_TX = { timeout: 60_000 } as const;

/** The most lots one audit row lists; the counts beside it are always whole. */
export const AUDIT_LOT_CAP = 50;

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
 * entry whose line is already gone. A plain task belongs to no treatment and
 * passes none.
 *
 * The order (lines, tasks, entries, then the farm-wide locks) is the one on
 * `lockStockLedger`.
 */
export async function lockTreatmentRows(
    db: PrismaTx,
    ctx: RequestContext,
    treatment: { taskIds: string[]; treatmentGroupId?: string | null },
): Promise<Array<{ id: string; operationParcelId: string | null }>> {
    const { taskIds, treatmentGroupId = null } = treatment;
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

/** One use of a product on the ledger: a CONSUMPTION that is not itself a reversal. */
export interface UseMovement {
    id: string;
    lotId: string;
    quantityDelta: unknown;
    unitId: string;
    occurredAt: Date;
    logEntryId: string | null;
    costAmount: unknown;
    costCurrency: string | null;
    /** From the dedup key, when the movement was posted for an operation line. */
    lineId: string | null;
    /** Already given back. */
    reversed: boolean;
}

/** `spray:<line>` for a line's first movement, `spray:<line>:<n>` for each later one. */
export const useKey = (lineId: string, earlier: number) =>
    earlier === 0 ? `spray:${lineId}` : `spray:${lineId}:${earlier}`;

/**
 * Every use posted for these entries or lines, taken back or not, oldest first.
 *
 * A line's uses are found by their key as well as by its entry: a movement keeps
 * the id of the entry it was posted for, also after that entry is deleted and
 * the line has a new one.
 *
 * What was taken back is a second read by key. As an `EXISTS` beside each row
 * it depended on the planner's statistics: right after a treatment of 5,000
 * parcels was written, it compared every movement with every other one and took
 * 20 seconds.
 */
export async function movementsOfUse(
    db: PrismaTx,
    ctx: RequestContext,
    of: { logEntryIds: string[]; lineIds: string[] },
): Promise<UseMovement[]> {
    if (of.logEntryIds.length === 0 && of.lineIds.length === 0) return [];
    const uses = await db.$queryRaw<Array<Omit<UseMovement, 'reversed'>>>`
        SELECT t."id", t."lotId", t."quantityDelta", t."unitId", t."occurredAt", t."logEntryId",
               t."costAmount", t."costCurrency",
               CASE WHEN t."idempotencyKey" LIKE 'spray:%'
                    THEN split_part(t."idempotencyKey", ':', 2) END AS "lineId"
          FROM "StockTransaction" t
         WHERE t."tenantId" = ${ctx.tenantId}
           AND t."type" = 'CONSUMPTION'
           AND COALESCE(t."idempotencyKey", '') NOT LIKE ${`${CONSUMPTION_REVERSAL_PREFIX}%`}
           AND (t."logEntryId" = ANY(${of.logEntryIds}::text[])
                OR (t."idempotencyKey" LIKE 'spray:%'
                    AND split_part(t."idempotencyKey", ':', 2) = ANY(${of.lineIds}::text[])))
         ORDER BY t."createdAt", t."id"`;
    if (uses.length === 0) return [];
    const keys = uses.map((u) => `${CONSUMPTION_REVERSAL_PREFIX}${u.id}`);
    const back = await db.$queryRaw<Array<{ key: string }>>`
        SELECT "idempotencyKey" AS "key" FROM "StockTransaction"
         WHERE "tenantId" = ${ctx.tenantId} AND "idempotencyKey" = ANY(${keys}::text[])`;
    const reversed = new Set(back.map((r) => r.key));
    return uses.map((u) => ({ ...u, reversed: reversed.has(`${CONSUMPTION_REVERSAL_PREFIX}${u.id}`) }));
}

/** The entries' harvest movements that were not taken back yet, oldest first. */
async function openHarvests(db: PrismaTx, ctx: RequestContext, logEntryIds: string[]) {
    if (logEntryIds.length === 0) return [];
    const rows = await db.stockTransaction.findMany({
        where: { tenantId: ctx.tenantId, type: 'HARVEST_IN', logEntryId: { in: logEntryIds } },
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
    // A reversal is never itself an original: that would post the harvest again.
    const keys = new Set(rows.map((r) => r.idempotencyKey));
    return rows.filter(
        (r) => !r.idempotencyKey?.startsWith(HARVEST_REVERSAL_PREFIX) && !keys.has(`${HARVEST_REVERSAL_PREFIX}${r.id}`),
    );
}

export function perLot(returned: Array<{ lotId: string; quantity: number }>): StockReversalResult {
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
 * One batched append, whatever the number of movements.
 */
export async function reverseInputConsumption(
    db: PrismaTx,
    ctx: RequestContext,
    input: StockReversalInput,
): Promise<StockReversalResult> {
    const uses = await movementsOfUse(db, ctx, { logEntryIds: input.logEntryIds, lineIds: input.lineIds ?? [] });
    const open = uses.filter((u) => !u.reversed);
    if (open.length === 0) return perLot([]);
    const { stockUseFrom } = await db.tenant.findUniqueOrThrow({
        where: { id: ctx.tenantId },
        select: { stockUseFrom: true },
    });
    const { counted, changesStock } = splitByCount(open, countDay(stockUseFrom));
    const { rows } = await appendStockTransactions(db, ctx, [
        ...open.map((o) => reversalOf(o, input.reason)),
        ...counted.map((o) => countStands(reversalOf(o, input.reason))),
    ]);
    // Deduplicated: a concurrent delete took it back first.
    return perLot(
        changesStock
            .filter((o) => !rows[open.indexOf(o)].deduplicated)
            .map((o) => ({ lotId: o.lotId, quantity: -Number(o.quantityDelta) })),
    );
}

/** The first day the farm deducts, `YYYY-MM-DD`; null when it has not counted. */
export const countDay = (stockUseFrom: Date | null) => stockUseFrom?.toISOString().slice(0, 10) ?? null;

/**
 * Uses being taken back, by whether the store changes with them. For one from
 * before the count it does not: the farmer looked at the shelf after it, so
 * giving the quantity back would put on the books what nobody has.
 */
export function splitByCount<T extends { occurredAt: Date }>(
    uses: T[],
    startDay: string | null,
): { counted: T[]; changesStock: T[] } {
    const isCounted = (u: T) => startDay !== null && dayKeyInTz(u.occurredAt, FARM_TIME_ZONE) < startDay;
    return { counted: uses.filter(isCounted), changesStock: uses.filter((u) => !isCounted(u)) };
}

/**
 * The row that goes with a movement about a use from before the count, and
 * leaves the lot as it was: the crop's record and its cost change, and what was
 * on the shelf at the count does not.
 */
export function countStands(movement: StockBatchInput): StockBatchInput {
    return {
        lotId: movement.lotId,
        type: 'ADJUSTMENT',
        quantityDelta: -movement.quantityDelta,
        unitId: movement.unitId,
        occurredAt: movement.occurredAt,
        logEntryId: movement.logEntryId,
        reason: COUNT_STANDS,
        idempotencyKey: `${COUNT_STANDS_PREFIX}${movement.idempotencyKey}`,
    };
}

/** The row that answers one consumption: everything the same, quantity and cost negated. */
export function reversalOf(original: UseMovement, reason: StockReversalReason): StockBatchInput {
    return {
        lotId: original.lotId,
        type: 'CONSUMPTION',
        quantityDelta: -Number(original.quantityDelta),
        unitId: original.unitId,
        occurredAt: original.occurredAt,
        logEntryId: original.logEntryId,
        reason,
        costAmount: original.costAmount == null ? null : -Number(original.costAmount),
        costCurrency: original.costCurrency,
        idempotencyKey: `${CONSUMPTION_REVERSAL_PREFIX}${original.id}`,
    };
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
    const open = await openHarvests(db, ctx, input.logEntryIds);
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
    // A line that outlives its record is still «done», and must not be deducted
    // again by the next delivery or correction.
    if (input.logEntryIds.length > 0) {
        await db.operationParcel.updateMany({
            where: {
                tenantId: ctx.tenantId,
                productItemId: { not: null },
                logEntries: { some: { id: { in: input.logEntryIds } } },
            },
            data: { stockNote: 'RECORD_DELETED' satisfies StockNote },
        });
    }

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
