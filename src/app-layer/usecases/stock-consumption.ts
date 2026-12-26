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
import { codedConflict } from '@/lib/errors/types';
import { HARVEST_REVERSAL_PREFIX, useKey, USE_REVERSAL_PREFIX, withdrawalKey } from '@/lib/inventory/use-keys';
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

// Every key names the ORIGINAL movement, so a second call for the same entry finds
// the first one's rows and adds nothing.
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

/**
 * On an ADJUSTMENT: a use was given back to a harvest lot that has been
 * withdrawn since. That harvest never happened, so there is nothing to put back.
 */
export const LOT_WITHDRAWN = 'LOT_WITHDRAWN';

/** What came back, per lot. Quantities are in the lot's own unit. */
export interface StockReversalResult {
    movements: number;
    lots: Array<{ lotId: string; quantity: number }>;
}

/**
 * Limit for a transaction that may give back a whole treatment's stock, or settle
 * every use that was waiting for a delivery or a count.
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
): Promise<Array<{ id: string; operationParcelId: string | null; occurredAt: Date }>> {
    const { taskIds, treatmentGroupId = null } = treatment;
    const lines = await db.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "OperationParcel"
         WHERE "tenantId" = ${ctx.tenantId} AND "taskId" = ANY(${taskIds}::text[])
         ORDER BY "id" FOR UPDATE`;
    await db.$queryRaw`
        SELECT "id" FROM "Task"
         WHERE "tenantId" = ${ctx.tenantId} AND "id" = ANY(${taskIds}::text[])
         ORDER BY "id" FOR UPDATE`;
    return db.$queryRaw<Array<{ id: string; operationParcelId: string | null; occurredAt: Date }>>`
        SELECT "id", "operationParcelId", "occurredAt" FROM "LogEntry"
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
    /** Its lot is a harvest that was withdrawn as recorded by mistake. */
    lotWithdrawn: boolean;
    /** Already given back. */
    reversed: boolean;
}

export { useKey };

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
               t."costAmount", t."costCurrency", l."withdrawnAt" IS NOT NULL AS "lotWithdrawn",
               CASE WHEN t."idempotencyKey" LIKE 'spray:%'
                    THEN split_part(t."idempotencyKey", ':', 2) END AS "lineId"
          FROM "StockTransaction" t
          JOIN "InventoryLot" l ON l."id" = t."lotId" AND l."tenantId" = t."tenantId"
         WHERE t."tenantId" = ${ctx.tenantId}
           AND t."type" = 'CONSUMPTION'
           AND COALESCE(t."idempotencyKey", '') NOT LIKE ${`${USE_REVERSAL_PREFIX}%`}
           AND (t."logEntryId" = ANY(${of.logEntryIds}::text[])
                OR (t."idempotencyKey" LIKE 'spray:%'
                    AND split_part(t."idempotencyKey", ':', 2) = ANY(${of.lineIds}::text[])))
         ORDER BY t."createdAt", t."id"`;
    if (uses.length === 0) return [];
    const keys = uses.map((u) => `${USE_REVERSAL_PREFIX}${u.id}`);
    const back = await db.$queryRaw<Array<{ key: string }>>`
        SELECT "idempotencyKey" AS "key" FROM "StockTransaction"
         WHERE "tenantId" = ${ctx.tenantId} AND "idempotencyKey" = ANY(${keys}::text[])`;
    const reversed = new Set(back.map((r) => r.key));
    return uses.map((u) => ({ ...u, reversed: reversed.has(`${USE_REVERSAL_PREFIX}${u.id}`) }));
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
        ...counted.map((o) => countStands(reversalOf(o, input.reason), standsBecause(o))),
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
 * giving the quantity back would put on the books what nobody has. Nor for one
 * that came off a harvest withdrawn since: its stock was written off for good.
 */
export function splitByCount<T extends { occurredAt: Date; lotWithdrawn: boolean }>(
    uses: T[],
    startDay: string | null,
): { counted: T[]; changesStock: T[] } {
    const isCounted = (u: T) =>
        u.lotWithdrawn || (startDay !== null && dayKeyInTz(u.occurredAt, FARM_TIME_ZONE) < startDay);
    return { counted: uses.filter(isCounted), changesStock: uses.filter((u) => !isCounted(u)) };
}

/** Which of the two reasons keeps the store as it is for a use `splitByCount` calls counted. */
export const standsBecause = (use: { lotWithdrawn: boolean }) => (use.lotWithdrawn ? LOT_WITHDRAWN : COUNT_STANDS);

/**
 * The row that goes with a movement about a use from before the count (or off a
 * withdrawn harvest), and leaves the lot as it was: the crop's record and its
 * cost change, and what was on the shelf at the count does not.
 */
export function countStands(
    movement: StockBatchInput,
    reason: typeof COUNT_STANDS | typeof LOT_WITHDRAWN = COUNT_STANDS,
): StockBatchInput {
    return {
        lotId: movement.lotId,
        type: 'ADJUSTMENT',
        quantityDelta: -movement.quantityDelta,
        unitId: movement.unitId,
        occurredAt: movement.occurredAt,
        logEntryId: movement.logEntryId,
        reason,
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
        idempotencyKey: `${USE_REVERSAL_PREFIX}${original.id}`,
    };
}

/** Movements by which stock LEAVES a lot for somewhere a recall has to follow it. */
const GIVEN_OUT = ['CONSUMPTION', 'SALE_OUT', 'TRANSFER', 'DISPOSAL'] as const;

/** An ADJUSTMENT the product wrote to balance something else, not a person's correction. */
const isOwnBalance = (lotId: string, key: string | null) =>
    key === withdrawalKey(lotId) || !!key?.startsWith(COUNT_STANDS_PREFIX);

/**
 * How much of a lot a person has corrected away and not put back. A correction
 * with a reason is the one way the product has to say grain was sold or thrown
 * away, and its words cannot tell that from moisture, so it counts as given out.
 *
 * Measured from the highest point the corrections reached: another trailer
 * typed as +100 does not cover the 80 sold after it. `corrections` oldest first.
 */
function correctedAway(corrections: number[]): number {
    let sum = 0;
    let peak = 0;
    for (const delta of corrections) {
        sum = round(sum + delta, 4);
        peak = Math.max(peak, sum);
    }
    return round(peak - sum, 4);
}

/**
 * Take back the stock these harvest entries produced: a negative HARVEST_IN on
 * the lot for everything the harvest left there, hand corrections included, and
 * then the lot itself is archived. "What's deleted is deleted."
 *
 * ## A harvest that has given something out stays
 *
 * Refused with a code, and the whole deletion with it, when any of the lot was
 * used, sold or blended, another lot derives from it, or a person corrected some
 * of it away (`correctedAway`). That produce is gone
 * from the farm and a recall starts from its lot, whose link to the field and to
 * the season's inputs is the journal entry: with the entry deleted, work
 * recorded or corrected later would never reach the lot, and the field's next
 * harvest would reach back past it. `withdrawHarvestLot` is the way to undo it.
 *
 * Refused too for the farm's own seed, and anything else a count covers, when
 * the farm counted its stock after the harvest was put there. The count vouches
 * for what is on the shelf, as it does for a use (`splitByCount`). Harvested
 * produce is not counted.
 *
 * A withdrawn harvest that gave nothing out is empty already; its lot is
 * archived and its entry may go.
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
    const lotIds = [...new Set(open.map((o) => o.lotId))];
    const [lots, sums, corrections, { stockUseFrom }] = await Promise.all([
        db.inventoryLot.findMany({
            where: { tenantId: ctx.tenantId, id: { in: lotIds } },
            select: {
                id: true,
                lotCode: true,
                quantityOnHand: true,
                withdrawnAt: true,
                item: { select: { category: true } },
                // A child that was itself deleted is in no trace.
                _count: { select: { linksAsParent: { where: { childLot: { deletedAt: null } } } } },
            },
            // guardrail-allow: unbounded — the lots of the harvests being deleted.
        }),
        db.stockTransaction.groupBy({
            by: ['lotId', 'type'],
            where: { tenantId: ctx.tenantId, lotId: { in: lotIds } },
            _sum: { quantityDelta: true },
        }),
        db.stockTransaction.findMany({
            where: { tenantId: ctx.tenantId, lotId: { in: lotIds }, type: 'ADJUSTMENT' },
            select: { lotId: true, quantityDelta: true, idempotencyKey: true },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            // guardrail-allow: unbounded — the corrections of those lots; a cut
            // would delete the record of grain that left the farm.
        }),
        db.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId }, select: { stockUseFrom: true } }),
    ]);
    const lotById = new Map(lots.map((l) => [l.id, l]));
    const moved = (lotId: string, type: string) =>
        Number(sums.find((s) => s.lotId === lotId && s.type === type)?._sum.quantityDelta ?? 0);
    const startDay = countDay(stockUseFrom);

    for (const { lotId, occurredAt } of open) {
        const lot = lotById.get(lotId);
        if (!lot) continue;
        const byHand = corrections.filter((c) => c.lotId === lotId && !isOwnBalance(lotId, c.idempotencyKey));
        const gaveOut =
            lot._count.linksAsParent > 0
            || GIVEN_OUT.some((type) => moved(lotId, type) < 0)
            || correctedAway(byHand.map((c) => Number(c.quantityDelta))) > 0;
        // A harvest is posted when it is typed, so its own day says whether the count saw it.
        const counted =
            !lot.withdrawnAt
            && lot.item.category !== 'HARVESTED_PRODUCE'
            && startDay !== null
            && dayKeyInTz(occurredAt, FARM_TIME_ZONE) < startDay;
        if (gaveOut || counted) throw harvestStays(lot);
    }

    const returned: Array<{ lotId: string; quantity: number }> = [];
    for (const original of open) {
        const lot = lotById.get(original.lotId);
        if (!lot) continue;
        const produced = Number(original.quantityDelta);
        // What came into the lot from elsewhere: a receipt, or another harvest.
        const elsewhere = Math.max(0, round(moved(lot.id, 'RECEIPT') + moved(lot.id, 'HARVEST_IN') - produced, 4));
        const quantity = Math.max(0, round(Number(lot.quantityOnHand) - elsewhere, 4));
        if (quantity > 0) {
            const res = await appendStockTransaction(db, ctx, {
                lotId: lot.id,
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
                        : -round(Number(original.costAmount) * Math.min(1, quantity / produced), 2),
                costCurrency: original.costCurrency,
                idempotencyKey: `${HARVEST_REVERSAL_PREFIX}${original.id}`,
            });
            if (res.deduplicated) continue;
            returned.push({ lotId: lot.id, quantity: -quantity });
        }
        // Nothing else was ever put in it.
        if (elsewhere === 0) await InventoryRepository.archiveDeletedHarvestLot(db, ctx, lot);
    }
    return perLot(returned);
}

function harvestStays(lot: { id: string; withdrawnAt: Date | null }) {
    return lot.withdrawnAt
        ? // Nothing left to do: do not send the farmer back to a withdrawal
          // that is already made.
          codedConflict(
              'JOURNAL_HARVEST_WITHDRAWN',
              'This harvest is already withdrawn. Part of it had left its lot, so its journal entry stays as the record of the lot.',
              undefined,
              { lotId: lot.id },
          )
        : codedConflict(
              'JOURNAL_HARVEST_HAS_LOT',
              'Part of this harvest was used, sold, corrected away or counted since, so it cannot be deleted. Withdraw the harvest from its lot in Inventory instead.',
              undefined,
              { lotId: lot.id },
          );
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

/** The fields whose harvests a deletion bears on, and from which moment. */
export interface TouchedSeasons {
    parcelIds: string[];
    since: Date;
}

/**
 * Where these entries and lines stand in their fields' seasons: a harvest ends
 * one, and an application is an input of one. Read while the rows still say so.
 */
async function touchedSeasons(
    db: PrismaTx,
    ctx: RequestContext,
    input: StockReversalInput,
): Promise<TouchedSeasons | null> {
    const rows = await db.$queryRaw<Array<{ parcelId: string | null; at: Date | null }>>`
        SELECT op."parcelId", LEAST(le."occurredAt", op."completedAt") AS "at"
          FROM "LogEntry" le
          JOIN "OperationParcel" op ON op."id" = le."operationParcelId" AND op."tenantId" = le."tenantId"
         WHERE le."tenantId" = ${ctx.tenantId} AND le."id" = ANY(${input.logEntryIds}::text[])
         UNION
        SELECT op."parcelId", op."completedAt"
          FROM "OperationParcel" op
         WHERE op."tenantId" = ${ctx.tenantId} AND op."id" = ANY(${input.lineIds ?? []}::text[])
         UNION
        SELECT l."attributesJson"->>'harvestedFromParcelId', le."occurredAt"
          FROM "StockTransaction" t
          JOIN "LogEntry" le ON le."id" = t."logEntryId" AND le."tenantId" = t."tenantId"
          JOIN "InventoryLot" l ON l."id" = t."lotId" AND l."tenantId" = t."tenantId"
         WHERE t."tenantId" = ${ctx.tenantId} AND t."type" = 'HARVEST_IN'
           AND t."logEntryId" = ANY(${input.logEntryIds}::text[])`;
    const placed = rows.filter((r): r is { parcelId: string; at: Date } => !!r.parcelId && !!r.at);
    if (placed.length === 0) return null;
    return {
        parcelIds: [...new Set(placed.map((r) => r.parcelId))],
        since: new Date(Math.min(...placed.map((r) => r.at.getTime()))),
    };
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
 * `seasons` is for the caller to hand to `relinkFieldHarvests` AFTER the delete:
 * the harvests around these entries are read again without them. Null when they
 * name no field.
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
): Promise<{
    consumption: StockReversalResult;
    harvest: StockReversalResult;
    yieldRecords: number;
    seasons: TouchedSeasons | null;
}> {
    const seasons = await touchedSeasons(db, ctx, input);
    // The re-read after the delete takes this lock, and the audit row below
    // comes before it. See the lock order on `lockStockLedger`.
    if (seasons) await lockStockLedger(db, ctx);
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
    return { consumption, harvest, yieldRecords, seasons };
}
