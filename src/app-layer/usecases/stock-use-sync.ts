/**
 * What the stock ledger says a record used, made equal to what the record says.
 *
 * ## The rule
 *
 * For every completed operation line with a product, the uses that are OPEN on
 * the ledger (posted and not taken back) are the line's product, its quantity
 * and its day. For any other line there are none. `syncInputConsumption` is the
 * one place that works out the difference and posts it, for one line or for ten
 * thousand, whichever way the line got into its state: completed, un-marked,
 * corrected, or with its task deleted. No caller computes a delta.
 *
 * A record that is ERASED goes through `undoEntryEffects` instead, because
 * after it there is nothing left to compare with.
 *
 * ## A change is a reversal and a new use, never a difference
 *
 * The ledger is append-only and hash-chained, and a row's cost was worked out
 * for its own lot, day and price. So a corrected use gives the whole old one
 * back and posts the whole new one.
 *
 * ## When a use is posted at all
 *
 * `Tenant.stockUseFrom` is the day of the farm's opening count. Without one a
 * completed task is deducted and a diary record is not (owner, 2026-10-13); with
 * one both are, from that day on (owner, 2026-12-24). These gates decide whether
 * a use STARTS to be counted. One that is on the ledger already is kept in step
 * whatever the settings say today, or a later correction would give back stock
 * that was used.
 *
 * What was used before the count is inside the count. So a use from before it
 * that is on the ledger already can still be corrected or taken back, and the
 * crop's cost follows, but the store does not: `countStands` answers each such
 * movement with one more.
 *
 * ## What it changes beside the stock
 *
 * The harvests of the fields it touched are read again (`harvest-lineage.ts`):
 * a use is what links a product to the harvest that followed it. So are those of
 * a harvest job whose task was deleted: it no longer ends a season.
 *
 * ## Why a line says what happened to it
 *
 * `OperationParcel.stockNote` holds the reason nothing was posted. It is what
 * lets a later delivery find the uses waiting for it, and it is written here and
 * by `undoEntryEffects` only.
 *
 * @module usecases/stock-use-sync
 */
import type { PrismaTx } from '@/lib/db-context';
import type { RequestContext } from '../types';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { internal } from '@/lib/errors/types';
import { chooseLots, type LotShare, type LotToUse } from '@/lib/inventory/choose-lots';
import { appendStockTransactions, lockStockLedger, type StockBatchInput } from '@/lib/inventory/stock-ledger';
import { resolveEnabledModules } from '@/lib/modules';
import { logger } from '@/lib/observability/logger';
import { appliesAProduct } from '@/lib/operations/line-kind';
import { appliedQuantityInUnit } from '@/lib/units/applied-quantity';
import { convert } from '@/lib/units/unit-conversion';
import { logEvent } from '../events/audit';
import { relinkFieldHarvests } from './harvest-lineage';
import { ModuleSettingsRepository } from '../repositories/ModuleSettingsRepository';
import {
    AUDIT_LOT_CAP,
    countDay,
    countStands,
    lockTreatmentRows,
    perLot,
    reversalOf,
    splitByCount,
    standsBecause,
    useKey,
    movementsOfUse,
    type StockReversalReason,
    type StockReversalResult,
    type UseMovement,
} from './stock-consumption';

/** Why a completed line's use is not on the ledger. */
export type StockNote =
    | 'NO_STOCK'
    | 'UNIT_MISMATCH'
    | 'NO_QUANTITY'
    | 'BEFORE_START'
    | 'DIARY_OFF'
    | 'MODULE_OFF'
    /** The ledger refused; the record was saved without it. The next sync repairs it. */
    | 'FAILED'
    /** The diary record was erased and its use given back; only the line is left. */
    | 'RECORD_DELETED';

/** What a delivery can settle: the use was wanted and could not be posted. */
export const SETTLED_BY_A_DELIVERY: readonly StockNote[] = ['NO_STOCK', 'UNIT_MISMATCH', 'FAILED'];

export interface LineStock {
    note: StockNote | null;
    /** What THIS call posted for the line; empty when it was right already. */
    posted: Array<LotShare & { unitKey: string }>;
    /** A lot this call drew on is below zero after it. */
    overdrawn: boolean;
}

export interface StockUseSync {
    lines: Map<string, LineStock>;
    used: StockReversalResult;
    returned: StockReversalResult;
}

export interface StockUseSyncOptions {
    /** Written on the movements given back. */
    reason: StockReversalReason;
    /** What the farmer changed, for the audit row. */
    subject: { entityType: string; entityId: string };
    /**
     * Save the record even when the ledger refuses: the lines are marked
     * `FAILED` and the caller's transaction goes on. For the diary, which must
     * never lose a treatment because of the store.
     */
    recordComesFirst?: boolean;
}

const lineSelect = {
    id: true,
    parcelId: true,
    status: true,
    completedAt: true,
    productItemId: true,
    doseValue: true,
    doseUnitId: true,
    treatedAreaHa: true,
    stockNote: true,
    doseUnit: { select: { measure: true, key: true } },
    parcel: { select: { areaHa: true } },
    task: { select: { deletedAt: true, treatmentGroupId: true } },
} as const;

type Num = { toString(): string } | null;
interface LineRow {
    id: string;
    completedAt: Date | null;
    doseValue: Num;
    treatedAreaHa: Num;
    doseUnit: { measure: string; key: string } | null;
    parcel: { areaHa: Num };
}

const num = (v: Num) => (v === null ? null : Number(v));
const dayOf = (at: Date) => dayKeyInTz(at, FARM_TIME_ZONE);

/** The whole use of a line, in the unit asked for. */
const amountOf = (line: LineRow) => (unitKey: string) =>
    appliedQuantityInUnit(
        {
            doseValue: Number(line.doseValue),
            doseUnit: line.doseUnit ?? undefined,
            treatedAreaHa: num(line.treatedAreaHa),
            parcelAreaHa: num(line.parcel.areaHa),
        },
        unitKey,
    );

/**
 * Make the ledger agree with these lines. The caller has their rows locked, in
 * the order on `lockStockLedger`, and has already written the state it wants.
 */
export async function syncInputConsumption(
    db: PrismaTx,
    ctx: RequestContext,
    lineIds: string[],
    opts: StockUseSyncOptions,
): Promise<StockUseSync> {
    if (lineIds.length === 0) return nothing();
    // Before the savepoint: a lock taken after it is lost when it rolls back.
    await lockStockLedger(db, ctx);
    if (!opts.recordComesFirst) return sync(db, ctx, lineIds, opts);

    await db.$executeRawUnsafe('SAVEPOINT stock_use_sync');
    try {
        const result = await sync(db, ctx, lineIds, opts);
        await db.$executeRawUnsafe('RELEASE SAVEPOINT stock_use_sync');
        return result;
    } catch (err) {
        await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT stock_use_sync');
        logger.error('stock ledger refused a use, the record was saved without it', {
            component: 'usecase',
            operation: 'stockUse.sync',
            tenantId: ctx.tenantId,
            subject: opts.subject,
            lines: lineIds.length,
            err: err instanceof Error ? err : new Error(String(err)),
        });
        await db.operationParcel.updateMany({
            where: { tenantId: ctx.tenantId, id: { in: lineIds }, status: 'DONE', productItemId: { not: null } },
            data: { stockNote: 'FAILED' satisfies StockNote },
        });
        return { ...nothing(), lines: new Map(lineIds.map((id) => [id, { note: 'FAILED', posted: [], overdrawn: false }])) };
    }
}

const nothing = (): StockUseSync => ({
    lines: new Map(),
    used: { movements: 0, lots: [] },
    returned: { movements: 0, lots: [] },
});

async function sync(
    db: PrismaTx,
    ctx: RequestContext,
    lineIds: string[],
    opts: StockUseSyncOptions,
): Promise<StockUseSync> {
    // 1 — what the records say, and what the ledger says. A constant number of
    //     reads, whatever the number of lines.
    const [lines, entries, tenant, moduleSettings] = await Promise.all([
        db.operationParcel.findMany({
            where: { tenantId: ctx.tenantId, id: { in: lineIds } },
            select: lineSelect,
            orderBy: [{ completedAt: 'asc' }, { id: 'asc' }],
            // guardrail-allow: unbounded — the lines the caller is changing.
        }),
        db.logEntry.findMany({
            where: { tenantId: ctx.tenantId, operationParcelId: { in: lineIds }, type: 'INPUT_APPLICATION' },
            select: { id: true, operationParcelId: true, recordedInDiary: true, occurredAt: true },
            // guardrail-allow: unbounded — one entry per line being changed.
        }),
        db.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId }, select: { stockUseFrom: true } }),
        ModuleSettingsRepository.get(db, ctx),
    ]);
    const entryOf = new Map(entries.map((e) => [e.operationParcelId!, e]));
    const lineOfEntry = new Map(entries.map((e) => [e.id, e.operationParcelId!]));
    const uses = await movementsOfUse(db, ctx, { logEntryIds: entries.map((e) => e.id), lineIds });
    const usesOf = new Map<string, UseMovement[]>();
    const lineOfUse = (use: UseMovement) => (use.logEntryId && lineOfEntry.get(use.logEntryId)) || use.lineId;
    for (const use of uses) {
        const lineId = lineOfUse(use);
        if (lineId) usesOf.set(lineId, [...(usesOf.get(lineId) ?? []), use]);
    }

    const lots = await lotsFor(db, ctx, lines, uses);
    const startDay = countDay(tenant.stockUseFrom);
    const inventoryOn = resolveEnabledModules(moduleSettings).includes('INVENTORY');

    // 2 — the plan, in memory. First everything that comes back, so that a use
    //     moved between two lines finds the lot full again.
    const returned: UseMovement[] = [];
    const notes = new Map<string, StockNote | null>();
    const toPost: typeof lines = [];
    for (const line of lines) {
        const open = (usesOf.get(line.id) ?? []).filter((u) => !u.reversed);
        const used = line.status === 'DONE' && line.task.deletedAt === null && appliesAProduct(line);
        if (!used || line.stockNote === 'RECORD_DELETED') {
            returned.push(...open);
            notes.set(line.id, used ? 'RECORD_DELETED' : null);
            continue;
        }
        const day = dayOf(line.completedAt!);
        const beforeStart = startDay !== null && day < startDay;
        if (open.length > 0) {
            if (isUseOf(line, day, open, lots.byId)) {
                notes.set(line.id, null);
                continue;
            }
            returned.push(...open);
        }
        const inDiary = entryOf.get(line.id)?.recordedInDiary ?? line.task.treatmentGroupId !== null;
        if (beforeStart && open.length === 0) notes.set(line.id, 'BEFORE_START');
        else if (open.length === 0 && !inventoryOn) notes.set(line.id, 'MODULE_OFF');
        else if (open.length === 0 && startDay === null && inDiary) notes.set(line.id, 'DIARY_OFF');
        else toPost.push(line);
    }

    const onHand = new Map([...lots.byId].map(([id, l]) => [id, Number(l.quantityOnHand)]));
    const move = (lotId: string, by: number) =>
        onHand.set(lotId, Math.round(((onHand.get(lotId) ?? 0) + by) * 1e4) / 1e4);
    // A use from before the count comes off the crop, and the count stands.
    const { counted, changesStock } = splitByCount(returned, startDay);
    for (const use of changesStock) move(use.lotId, -Number(use.quantityDelta));

    const posting: Array<{ lineId: string; share: LotShare; row: StockBatchInput; beforeCount: boolean }> = [];
    for (const line of toPost) {
        const beforeCount = startDay !== null && dayOf(line.completedAt!) < startDay;
        const choice = chooseLots({
            lots: lots.ofItem.get(line.productItemId!) ?? [],
            onHand,
            day: dayOf(line.completedAt!),
            dayOf: lots.receiptDay,
            amountIn: amountOf(line),
        });
        if (choice.kind !== 'TAKEN') {
            notes.set(line.id, choice.kind);
            continue;
        }
        notes.set(line.id, null);
        const earlier = usesOf.get(line.id)?.length ?? 0;
        choice.shares.forEach((share, i) => {
            const lot = lots.byId.get(share.lotId)!;
            if (!beforeCount) move(share.lotId, -share.quantity);
            posting.push({
                lineId: line.id,
                share,
                beforeCount,
                row: {
                    lotId: lot.id,
                    type: 'CONSUMPTION',
                    quantityDelta: -share.quantity,
                    unitId: lot.unitId,
                    occurredAt: line.completedAt!,
                    logEntryId: entryOf.get(line.id)?.id ?? null,
                    actorUserId: ctx.userId ?? null,
                    // Money only where the lot has a price; both are per the
                    // lot's own unit. `costAmount` is Decimal(14,2).
                    costAmount:
                        lot.unitCostAmount === null
                            ? null
                            : Math.round(share.quantity * Number(lot.unitCostAmount) * 100) / 100,
                    costCurrency: lot.unitCostCurrency,
                    idempotencyKey: useKey(line.id, earlier + i),
                },
            });
        });
    }

    // 3 — write it: one append for everything, then the lines' notes.
    const appended = await appendStockTransactions(db, ctx, [
        ...returned.map((u) => reversalOf(u, opts.reason)),
        ...counted.map((u) => countStands(reversalOf(u, opts.reason), standsBecause(u))),
        ...posting.flatMap((p) => (p.beforeCount ? [p.row, countStands(p.row)] : [p.row])),
    ]);
    // A spent key would leave the use off the ledger and say nothing.
    if (appended.rows.slice(returned.length + counted.length).some((row) => row.deduplicated)) {
        throw internal('A stock use was posted under a key that is already on the ledger.');
    }
    await writeNotes(db, ctx, lines, notes);

    const result: StockUseSync = {
        lines: new Map([...notes].map(([id, note]) => [id, { note, posted: [], overdrawn: false }])),
        used: perLot(posting.filter((p) => !p.beforeCount).map((p) => p.share)),
        returned: perLot(changesStock.map((u) => ({ lotId: u.lotId, quantity: -Number(u.quantityDelta) }))),
    };
    for (const { lineId, share, beforeCount } of posting) {
        const line = result.lines.get(lineId)!;
        line.posted.push({ ...share, unitKey: lots.byId.get(share.lotId)!.unit.key });
        line.overdrawn ||= !beforeCount && Number(appended.onHand.get(share.lotId)) < 0;
    }
    await relinkHarvests(db, ctx, opts, {
        lines,
        entryOf,
        moved: [
            ...(await harvestsGoneWithTheirTask(db, ctx, lines)),
            ...returned.map((use) => ({ lineId: lineOfUse(use), at: use.occurredAt })),
            ...posting.map((p) => ({ lineId: p.lineId, at: p.row.occurredAt! })),
        ],
    });
    report(ctx, opts, result);
    await audit(db, ctx, opts, result);
    return result;
}

/**
 * A use that appeared, changed or went is an input of the field's harvests that
 * day or later, however late it is recorded: by hand, by a delivery typed after
 * the work, or by the farm's first count. This is the one place all of them pass.
 */
async function relinkHarvests(
    db: PrismaTx,
    ctx: RequestContext,
    opts: StockUseSyncOptions,
    changed: {
        lines: Array<{ id: string; parcelId: string }>;
        entryOf: ReadonlyMap<string, { occurredAt: Date }>;
        moved: Array<{ lineId: string | null; at: Date }>;
    },
): Promise<void> {
    if (changed.moved.length === 0) return;
    const ids = new Set(changed.moved.map((m) => m.lineId));
    // The entry's day is the one a season is read by, and somebody may have
    // corrected it apart from the use's own.
    const days = [
        ...changed.moved.map((m) => m.at.getTime()),
        ...[...ids].flatMap((id) => (id && changed.entryOf.get(id)?.occurredAt.getTime()) || []),
    ];
    await relinkFieldHarvests(db, ctx, {
        parcelIds: changed.lines.filter((l) => ids.has(l.id)).map((l) => l.parcelId),
        since: new Date(days.reduce((a, b) => Math.min(a, b))),
        reason: `stock_use:${opts.reason}`,
    });
}

/**
 * A deleted task's harvest no longer ends its field's season
 * (`listFieldHarvests`), so the harvests after it are read again too. Its entry
 * has no product and moved nothing.
 */
async function harvestsGoneWithTheirTask(
    db: PrismaTx,
    ctx: RequestContext,
    lines: Array<{ id: string; status: string; task: { deletedAt: Date | null } }>,
): Promise<Array<{ lineId: string; at: Date }>> {
    const gone = lines.filter((l) => l.task.deletedAt !== null && l.status === 'DONE').map((l) => l.id);
    if (gone.length === 0) return [];
    const entries = await db.logEntry.findMany({
        where: { tenantId: ctx.tenantId, operationParcelId: { in: gone }, type: 'HARVEST' },
        select: { operationParcelId: true, occurredAt: true },
        // guardrail-allow: unbounded — the entries of the lines being deleted.
    });
    return entries.map((e) => ({ lineId: e.operationParcelId!, at: e.occurredAt }));
}

/** The lots of every product in play, and the ones earlier uses came off. */
export async function lotsFor(
    db: PrismaTx,
    ctx: RequestContext,
    lines: Array<{ productItemId: string | null }>,
    uses: UseMovement[],
) {
    const itemIds = [...new Set(lines.flatMap((l) => (l.productItemId ? [l.productItemId] : [])))];
    const rows = await db.inventoryLot.findMany({
        where: {
            tenantId: ctx.tenantId,
            OR: [{ itemId: { in: itemIds } }, { id: { in: [...new Set(uses.map((u) => u.lotId))] } }],
        },
        select: {
            id: true,
            itemId: true,
            unitId: true,
            unit: { select: { key: true, symbol: true } },
            quantityOnHand: true,
            unitCostAmount: true,
            unitCostCurrency: true,
            expiresAt: true,
            receivedAt: true,
            createdAt: true,
            deletedAt: true,
            withdrawnAt: true,
            isSampleData: true,
        },
        // guardrail-allow: unbounded — a cut would hide a lot and post the use
        // on the wrong one.
    });
    type Lot = (typeof rows)[number];
    const ofItem = new Map<string, LotToUse[]>();
    for (const lot of rows) {
        // A withdrawn harvest never happened: nothing can be used from it.
        if (lot.deletedAt !== null || lot.withdrawnAt !== null || lot.isSampleData) continue;
        ofItem.set(lot.itemId, [...(ofItem.get(lot.itemId) ?? []), { ...lot, unitKey: lot.unit.key }]);
    }
    // Asked once per line and lot; formatting a date in a time zone is slow.
    const days = new Map<number, string>();
    const receiptDay = (at: Date) => {
        const known = days.get(at.getTime()) ?? dayOf(at);
        days.set(at.getTime(), known);
        return known;
    };
    return { byId: new Map<string, Lot>(rows.map((l) => [l.id, l])), ofItem, receiptDay };
}

/** Are these open movements exactly this line's product, quantity and day? */
function isUseOf(
    line: LineRow & { productItemId: string | null },
    day: string,
    open: UseMovement[],
    lots: Map<string, { itemId: string; unit: { key: string } }>,
): boolean {
    const amount = amountOf(line);
    const keys = new Set<string>();
    let share = 0;
    let whole = Infinity;
    for (const use of open) {
        const lot = lots.get(use.lotId);
        const needed = lot && amount(lot.unit.key);
        if (!lot || lot.itemId !== line.productItemId || !needed || dayOf(use.occurredAt) !== day) return false;
        keys.add(lot.unit.key);
        share += -Number(use.quantityDelta) / needed;
        whole = Math.min(whole, needed);
    }
    // In one unit the shares add up exactly. Over several, each was rounded to
    // four places on its own.
    const tolerance = keys.size === 1 ? 1e-6 : 0.00006 * open.length;
    return Math.abs(share - 1) * whole < tolerance;
}

async function writeNotes(
    db: PrismaTx,
    ctx: RequestContext,
    lines: Array<{ id: string; stockNote: string | null }>,
    notes: Map<string, StockNote | null>,
): Promise<void> {
    const changed = new Map<StockNote | null, string[]>();
    for (const line of lines) {
        const note = notes.get(line.id) ?? null;
        if (note !== line.stockNote) changed.set(note, [...(changed.get(note) ?? []), line.id]);
    }
    for (const [stockNote, ids] of changed) {
        await db.operationParcel.updateMany({
            where: { tenantId: ctx.tenantId, id: { in: ids } },
            data: { stockNote },
        });
    }
}

/** A use the store could not take as recorded is something somebody must look at. */
function report(ctx: RequestContext, opts: StockUseSyncOptions, result: StockUseSync): void {
    const count = (test: (l: LineStock) => boolean) => [...result.lines.values()].filter(test).length;
    const overdrawn = count((l) => l.overdrawn);
    const unitMismatch = count((l) => l.note === 'UNIT_MISMATCH');
    if (overdrawn + unitMismatch === 0) return;
    logger.warn('a use does not fit the stock', {
        component: 'usecase',
        operation: 'stockUse.sync',
        tenantId: ctx.tenantId,
        subject: opts.subject,
        overdrawn,
        unitMismatch,
    });
}

async function audit(
    db: PrismaTx,
    ctx: RequestContext,
    opts: StockUseSyncOptions,
    { used, returned }: StockUseSync,
): Promise<void> {
    if (used.movements + returned.movements === 0) return;
    const parts = [
        ...(returned.movements > 0 ? [`${returned.movements} use(s) returned to stock`] : []),
        ...(used.movements > 0 ? [`${used.movements} use(s) deducted`] : []),
    ];
    const summary = `Stock use: ${parts.join(', ')}`;
    await logEvent(db, ctx, {
        action: 'STOCK_USE_SYNCED',
        entityType: opts.subject.entityType,
        entityId: opts.subject.entityId,
        details: summary,
        detailsJson: {
            category: 'custom',
            summary,
            data: {
                ...(returned.movements > 0 ? { reason: opts.reason } : {}),
                usedMovements: used.movements,
                returnedMovements: returned.movements,
                // Signed as the lot moved.
                lots: [
                    ...returned.lots,
                    ...used.lots.map((l) => ({ lotId: l.lotId, quantity: -l.quantity })),
                ].slice(0, AUDIT_LOT_CAP),
            },
        },
    });
}

/**
 * Tasks are about to be deleted: lock what that writes, in order, and return
 * the lines whose use has to come back, or whose harvest stops ending its
 * field's season. Sync them after the delete, before the audit rows.
 */
export async function lockUsesOfTasks(db: PrismaTx, ctx: RequestContext, taskIds: string[]): Promise<string[]> {
    await lockTreatmentRows(db, ctx, { taskIds });
    const lines = await db.operationParcel.findMany({
        where: {
            tenantId: ctx.tenantId,
            taskId: { in: taskIds },
            status: 'DONE',
            OR: [{ productItemId: { not: null } }, { logEntries: { some: { type: 'HARVEST' } } }],
        },
        select: { id: true },
        // guardrail-allow: unbounded — every line of the tasks being deleted.
    });
    if (lines.length > 0) await lockStockLedger(db, ctx);
    return lines.map((l) => l.id);
}

/** The most waiting uses one delivery settles; the next delivery takes the rest. */
export const SETTLE_LIMIT = 500;

/**
 * A lot arrived: post the uses of its product that were waiting for one, oldest
 * first. Runs under the ledger lock the delivery holds, so the lines are taken
 * with SKIP LOCKED: whoever holds one is changing it, will wait for this lock,
 * and will see the lot. Waiting for them here would be a deadlock.
 */
export async function settleWaitingUses(
    db: PrismaTx,
    ctx: RequestContext,
    delivery: { itemId: string; lotId: string },
): Promise<StockUseSync> {
    const waiting = await db.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "OperationParcel"
         WHERE "tenantId" = ${ctx.tenantId}
           AND "productItemId" = ${delivery.itemId}
           AND "status" = 'DONE'
           AND "stockNote" = ANY(${[...SETTLED_BY_A_DELIVERY]}::text[])
         -- A use in a unit no lot converts to waits for good; it must not use up
         -- the limit before the ones this delivery can settle.
         ORDER BY ("stockNote" = 'UNIT_MISMATCH'), "completedAt", "id"
         LIMIT ${SETTLE_LIMIT}
           FOR UPDATE SKIP LOCKED`;
    return syncInputConsumption(db, ctx, waiting.map((w) => w.id), {
        reason: 'USE_CORRECTED',
        subject: { entityType: 'InventoryLot', entityId: delivery.lotId },
        // A delivery that is on the farm must be recorded whatever an old use does.
        recordComesFirst: true,
    });
}

/** What a delivery settled: how many uses, and how much of it in the unit asked for. */
export interface SettledUses {
    count: number;
    quantity: number;
}

/** Null when nothing was waiting. */
export function settledUses(result: StockUseSync, unitKey: string): SettledUses | null {
    let count = 0;
    let quantity = 0;
    for (const { posted } of result.lines.values()) {
        if (posted.length === 0) continue;
        count++;
        for (const share of posted) quantity += convert(share.quantity, share.unitKey, unitKey);
    }
    return count > 0 ? { count, quantity: Math.round(quantity * 1e4) / 1e4 } : null;
}
