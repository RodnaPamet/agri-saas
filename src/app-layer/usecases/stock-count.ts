/**
 * «Преброй какво имаш» — what is on the shelf becomes what is in the books, and
 * from that day the diary deducts.
 *
 * ## What a counted quantity means
 *
 * What the farm has BEFORE anything used on the first day (`from`). Uses that
 * are recorded for that day already are therefore left on top of the count: 100
 * litres counted, 20 sprayed this morning, 80 in the books. Somebody who has
 * already worked today and counts what is left starts from tomorrow.
 *
 * ## Safe to send again
 *
 * The counted quantity is a state and not a difference, so the same count twice
 * changes nothing the second time. That is why there is no idempotency key.
 *
 * ## What it changes, in one transaction and under the ledger lock
 *
 * One ADJUSTMENT per lot that differs, with a reason code and never a cost: a
 * count is not a purchase. Then `Tenant.stockUseFrom`. Then the uses that were
 * waiting: from before the first day they are inside the count, and from it on
 * they come off the store.
 */
import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import type { RequestContext } from '../types';
import type { StockCountSchema } from '../schemas/inventory.schemas';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { countDay, STOCK_REVERSAL_TX } from './stock-consumption';
import { syncInputConsumption, type StockNote } from './stock-use-sync';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { dayKeyInTz, dayKeyToInstant, farmDayRange, FARM_TIME_ZONE, farmToday } from '@/lib/calendar-day-key';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import type { LotToUse } from '@/lib/inventory/choose-lots';
import { changesForCount } from '@/lib/inventory/count-lots';
import { appendStockTransactions, lockStockLedger, type StockBatchInput } from '@/lib/inventory/stock-ledger';
import { lostInRounding, storedUnitCost } from '@/lib/inventory/stored-unit-cost';
import { MAX_STOCK_QUANTITY } from '@/lib/schemas/column-limits';
import { canConvert, convert } from '@/lib/units/unit-conversion';

export type StockCountInput = z.infer<typeof StockCountSchema>;

/** On the ADJUSTMENT rows a count posts. Shown through `inventory.stockReason`. */
export const STOCK_COUNT_REASON = 'STOCK_COUNT';

/** A completed use with one of these is not on the ledger and could be. */
const WAITING: readonly StockNote[] = ['NO_STOCK', 'UNIT_MISMATCH', 'FAILED', 'DIARY_OFF', 'MODULE_OFF'];

/** Products used this recently are offered for counting though nothing is in the books. */
const RECENT_USE_DAYS = 365;

/** Products named one by one in the audit row. */
const AUDIT_PRODUCT_CAP = 50;

interface UnitRef {
    id: string;
    key: string;
    symbol: string;
}

export interface CountedProduct {
    itemId: string;
    name: string;
    category: string;
    unit: UnitRef;
    onHand: number;
    /** Without one, a counted quantity makes the product's first lot, and can carry a price. */
    hasLots: boolean;
}

export interface StockCountView {
    /** The first day the diary deducts, `YYYY-MM-DD`; null before the first count. */
    stockUseFrom: string | null;
    /** The days a count can start from now. */
    days: string[];
    /** Work with a product is recorded for today: what is on the shelf now is what is left after it. */
    usedToday: boolean;
    products: CountedProduct[];
}

export interface StockCountResult {
    stockUseFrom: string;
    products: Array<{ itemId: string; name: string; unit: UnitRef; onHandBefore: number; onHandAfter: number }>;
    /** Uses from the first day on that were waiting and came off the store now. */
    settledUses: number;
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/** Today and tomorrow, less any day before the last count. */
function countableDays(stockUseFrom: string | null, now: Date): string[] {
    const today = farmToday(now);
    const tomorrow = dayKeyInTz(farmDayRange(today).end, FARM_TIME_ZONE);
    return [today, tomorrow].filter((day) => stockUseFrom === null || day >= stockUseFrom);
}

export async function getStockCount(ctx: RequestContext, now: Date = new Date()): Promise<StockCountView> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const today = farmDayRange(farmToday(now));
        const since = new Date(now.getTime() - RECENT_USE_DAYS * 86_400_000);
        const [stockUseFrom, used, usedToday] = await Promise.all([
            startDayOf(db, ctx),
            db.operationParcel.findMany({
                where: {
                    tenantId: ctx.tenantId,
                    status: 'DONE',
                    completedAt: { gte: since },
                    productItemId: { not: null },
                    task: { deletedAt: null },
                },
                select: { productItemId: true },
                distinct: ['productItemId'],
                // guardrail-allow: unbounded — one row per product the farm used.
            }),
            db.operationParcel.findFirst({
                where: {
                    tenantId: ctx.tenantId,
                    status: 'DONE',
                    completedAt: { gte: today.start, lt: today.end },
                    productItemId: { not: null },
                    task: { deletedAt: null },
                },
                select: { id: true },
            }),
        ]);
        const items = await db.item.findMany({
            where: {
                tenantId: ctx.tenantId,
                deletedAt: null,
                category: { not: 'HARVESTED_PRODUCE' },
                OR: [
                    { id: { in: used.map((u) => u.productItemId!) } },
                    { lots: { some: { deletedAt: null, isSampleData: false } } },
                ],
            },
            select: itemSelect,
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            // guardrail-allow: unbounded — a product missing from the count is one
            // nobody counts, and it would be deducted from a wrong balance.
        });
        const lots = await lotsOf(db, ctx, items);
        return {
            stockUseFrom,
            days: countableDays(stockUseFrom, now),
            usedToday: usedToday !== null,
            products: items.map((item) => ({
                itemId: item.id,
                name: item.name,
                category: item.category,
                unit: item.defaultUnit,
                onHand: onHandIn(item.defaultUnit, lots.get(item.id) ?? []),
                hasLots: (lots.get(item.id) ?? []).length > 0,
            })),
        };
    });
}

export async function recordStockCount(
    ctx: RequestContext,
    input: StockCountInput,
    now: Date = new Date(),
): Promise<StockCountResult> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        // Before the first read: the balances and the start day are read, then written.
        await lockStockLedger(db, ctx);
        if (!countableDays(await startDayOf(db, ctx), now).includes(input.from)) {
            throw codedBadRequest(
                'STOCK_COUNT_DAY_NOT_ALLOWED',
                'A count starts today or tomorrow, and not before the last count.',
            );
        }
        const from = farmDayRange(input.from).start;
        const counted = await countedLines(db, ctx, input);
        const items = counted.map((c) => c.item);
        const before = await lotsOf(db, ctx, items);
        await openFirstLots(db, ctx, counted.filter((c) => c.quantity > 0 && !before.has(c.item.id)), now);
        const lots = await lotsOf(db, ctx, items);

        const usedSince = await usedFrom(db, ctx, [...lots.values()].flat().map((l) => l.id), from);
        // In the books from the first day on, whatever hour it was typed.
        const occurredAt = from < now ? from : now;
        const movements = counted.flatMap(({ item, quantity }): StockBatchInput[] => {
            const own = lots.get(item.id) ?? [];
            const unitOf = new Map(own.map((l) => [l.id, l.unitId]));
            return changesForCount({
                lots: own,
                // As if nothing had been used from the first day on yet.
                onHand: new Map(own.map((l) => [l.id, round4(l.onHand + (usedSince.get(l.id) ?? 0))])),
                counted: quantity,
                toLotUnit: (n, lotUnitKey) => inUnit(n, item.defaultUnit.key, lotUnitKey),
                day: input.from,
                dayOf: (date) => dayKeyInTz(date, FARM_TIME_ZONE),
            }).map(({ lotId, delta }) => ({
                lotId,
                type: 'ADJUSTMENT',
                quantityDelta: delta,
                unitId: unitOf.get(lotId)!,
                occurredAt,
                reason: STOCK_COUNT_REASON,
                actorUserId: ctx.userId ?? null,
            }));
        });
        await appendStockTransactions(db, ctx, movements);
        await db.tenant.update({
            where: { id: ctx.tenantId },
            data: { stockUseFrom: dayKeyToInstant(input.from) },
        });
        const settledUses = await settleFromCount(db, ctx, from);

        const after = await lotsOf(db, ctx, items);
        const products = items.map((item) => ({
            itemId: item.id,
            name: item.name,
            unit: item.defaultUnit,
            onHandBefore: onHandIn(item.defaultUnit, before.get(item.id) ?? []),
            onHandAfter: onHandIn(item.defaultUnit, after.get(item.id) ?? []),
        }));
        const summary = `Counted ${products.length} products; use deducts from ${input.from}`;
        await logEvent(db, ctx, {
            action: 'STOCK_COUNTED',
            entityType: 'Tenant',
            entityId: ctx.tenantId,
            details: summary,
            detailsJson: {
                category: 'custom',
                summary,
                data: {
                    from: input.from,
                    products: products.length,
                    movements: movements.length,
                    settledUses,
                    changed: products
                        .filter((p) => p.onHandBefore !== p.onHandAfter)
                        .slice(0, AUDIT_PRODUCT_CAP)
                        .map(({ itemId, onHandBefore, onHandAfter }) => ({ itemId, onHandBefore, onHandAfter })),
                },
            },
        });
        return { stockUseFrom: input.from, products, settledUses };
    }, STOCK_REVERSAL_TX);
}

// ─── What was typed ────────────────────────────────────────────────

const itemSelect = {
    id: true,
    name: true,
    category: true,
    defaultUnit: { select: { id: true, key: true, symbol: true } },
} as const;

interface CountedItem {
    id: string;
    name: string;
    category: string;
    defaultUnit: UnitRef;
}

interface CountedLine {
    item: CountedItem;
    /** In the product's unit. */
    quantity: number;
    unitCost: number | null;
}

/** Each line with its product, in the unit the product is kept in. */
async function countedLines(db: PrismaTx, ctx: RequestContext, input: StockCountInput): Promise<CountedLine[]> {
    const [items, units] = await Promise.all([
        db.item.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null, id: { in: input.lines.map((l) => l.itemId) } },
            select: itemSelect,
            // guardrail-allow: unbounded — one per line of the request, which is capped.
        }),
        db.unit.findMany({
            where: { id: { in: input.lines.flatMap((l) => (l.unitId ? [l.unitId] : [])) } },
            select: { id: true, key: true },
            // guardrail-allow: unbounded — the same.
        }),
    ]);
    const itemOf = new Map(items.map((i) => [i.id, i]));
    const unitKeyOf = new Map(units.map((u) => [u.id, u.key]));

    return input.lines.map((line) => {
        const item = itemOf.get(line.itemId);
        // Produce comes in from a harvest and goes out with a sale; no diary use
        // comes off it, so the first day means nothing for it.
        if (!item || item.category === 'HARVESTED_PRODUCE') {
            throw codedNotFound('PRODUCT_NOT_FOUND', 'That product was not found.');
        }
        const unit = item.defaultUnit;
        const typedIn = line.unitId && line.unitId !== unit.id ? unitKeyOf.get(line.unitId) : unit.key;
        if (typedIn === undefined || (typedIn !== unit.key && !canConvert(typedIn, unit.key))) {
            throw codedBadRequest(
                'DELIVERY_UNIT_NOT_CONVERTIBLE',
                'That unit cannot be converted to the unit the product is kept in.',
            );
        }
        const factor = inUnit(1, typedIn, unit.key);
        const exact = new Prisma.Decimal(line.quantity).times(factor);
        const quantity = exact.toDecimalPlaces(4);
        if (lostInRounding(exact, quantity) || quantity.gt(MAX_STOCK_QUANTITY)) {
            throw codedBadRequest(
                'DELIVERY_QUANTITY_OUT_OF_RANGE',
                'That quantity is too small or too large for the unit the product is kept in.',
            );
        }
        const price = line.unitCostAmount ?? null;
        return {
            item,
            quantity: quantity.toNumber(),
            unitCost: price === null ? null : storedUnitCost(new Prisma.Decimal(price).dividedBy(factor)),
        };
    });
}

/** By key first: a unit the conversion table does not know still equals itself. */
const inUnit = (quantity: number, fromKey: string, toKey: string) =>
    fromKey === toKey ? quantity : convert(quantity, fromKey, toKey);

// ─── The store ─────────────────────────────────────────────────────

interface CountedLot extends LotToUse {
    unitId: string;
    /** In the lot's own unit. */
    onHand: number;
}

/**
 * The live lots of these products that can be added up in the product's unit.
 * One kept in litres for a product now kept in kilograms is left as it is.
 */
async function lotsOf(
    db: PrismaTx,
    ctx: RequestContext,
    items: CountedItem[],
): Promise<Map<string, CountedLot[]>> {
    const unitKeyOf = new Map(items.map((i) => [i.id, i.defaultUnit.key]));
    const rows = await db.inventoryLot.findMany({
        where: {
            tenantId: ctx.tenantId,
            itemId: { in: [...unitKeyOf.keys()] },
            deletedAt: null,
            // A withdrawn harvest takes no more stock: what is on the shelf is not from it.
            withdrawnAt: null,
            isSampleData: false,
        },
        select: {
            id: true,
            itemId: true,
            unitId: true,
            unit: { select: { key: true } },
            quantityOnHand: true,
            expiresAt: true,
            receivedAt: true,
            createdAt: true,
        },
        // guardrail-allow: unbounded — a cut would count a product against part
        // of its stock.
    });
    const byItem = new Map<string, CountedLot[]>();
    for (const { itemId, unit, quantityOnHand, ...lot } of rows) {
        const productUnit = unitKeyOf.get(itemId)!;
        if (unit.key !== productUnit && !canConvert(unit.key, productUnit)) continue;
        const own = byItem.get(itemId) ?? [];
        own.push({ ...lot, unitKey: unit.key, onHand: Number(quantityOnHand) });
        byItem.set(itemId, own);
    }
    return byItem;
}

const onHandIn = (unit: UnitRef, lots: CountedLot[]) =>
    round4(lots.reduce((sum, l) => sum + inUnit(l.onHand, l.unitKey, unit.key), 0));

/** Something is on the shelf that the books never had: an empty lot for the count to fill. */
async function openFirstLots(db: PrismaTx, ctx: RequestContext, lines: CountedLine[], now: Date): Promise<void> {
    if (lines.length === 0) return;
    const prefix = `${farmToday(now)} · `;
    const taken = await db.inventoryLot.findMany({
        // Archived ones too: their numbers stay theirs.
        where: { tenantId: ctx.tenantId, itemId: { in: lines.map((l) => l.item.id) }, lotCode: { startsWith: prefix } },
        select: { itemId: true, lotCode: true },
        // guardrail-allow: unbounded — today's lots of the counted products.
    });
    const nextNumber = (itemId: string) =>
        1 + Math.max(0, ...taken
            .filter((t) => t.itemId === itemId)
            .map((t) => Number(t.lotCode.slice(prefix.length)))
            .filter(Number.isInteger));
    await db.inventoryLot.createMany({
        data: lines.map(({ item, unitCost }) => ({
            tenantId: ctx.tenantId,
            itemId: item.id,
            unitId: item.defaultUnit.id,
            lotCode: `${prefix}${nextNumber(item.id)}`,
            unitCostAmount: unitCost,
            unitCostCurrency: unitCost === null ? null : 'EUR',
        })),
    });
}

/** What was used of each lot on or after an instant, taken-back uses not counted. */
async function usedFrom(
    db: PrismaTx,
    ctx: RequestContext,
    lotIds: string[],
    from: Date,
): Promise<Map<string, number>> {
    const sums = await db.stockTransaction.groupBy({
        by: ['lotId'],
        where: { tenantId: ctx.tenantId, type: 'CONSUMPTION', lotId: { in: lotIds }, occurredAt: { gte: from } },
        _sum: { quantityDelta: true },
    });
    return new Map(sums.map((s) => [s.lotId, -Number(s._sum.quantityDelta ?? 0)]));
}

// ─── The uses that were waiting ────────────────────────────────────

async function startDayOf(db: PrismaTx, ctx: RequestContext): Promise<string | null> {
    const tenant = await db.tenant.findUniqueOrThrow({
        where: { id: ctx.tenantId },
        select: { stockUseFrom: true },
    });
    return countDay(tenant.stockUseFrom);
}

/**
 * Every use that was waiting gets its answer from the count. A line somebody
 * else is changing right now is skipped: that change waits for the ledger lock,
 * reads the new first day after it, and settles its own lines.
 */
async function settleFromCount(db: PrismaTx, ctx: RequestContext, from: Date): Promise<number> {
    await db.$executeRaw`
        UPDATE "OperationParcel" SET "stockNote" = 'BEFORE_START'
         WHERE "id" IN (
             SELECT "id" FROM "OperationParcel"
              WHERE "tenantId" = ${ctx.tenantId}
                AND "status" = 'DONE'
                AND "stockNote" = ANY(${[...WAITING]}::text[])
                AND "completedAt" < ${from}
                FOR UPDATE SKIP LOCKED)`;
    const waiting = await db.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "OperationParcel"
         WHERE "tenantId" = ${ctx.tenantId}
           AND "status" = 'DONE'
           AND "stockNote" = ANY(${[...WAITING]}::text[])
           AND "completedAt" >= ${from}
         ORDER BY "completedAt", "id"
           FOR UPDATE SKIP LOCKED`;
    const { lines } = await syncInputConsumption(db, ctx, waiting.map((w) => w.id), {
        reason: 'USE_CORRECTED',
        subject: { entityType: 'Tenant', entityId: ctx.tenantId },
        // What is on the shelf must be recorded whatever one use does.
        recordComesFirst: true,
    });
    return [...lines.values()].filter((l) => l.posted.length > 0).length;
}
