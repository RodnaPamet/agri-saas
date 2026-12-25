/**
 * «Нова доставка» — a product arrived.
 *
 * What a person knows at that moment is one fact: 100 kg of this, from them, at
 * this price. The books need four rows for it — sometimes a product, always a
 * lot and its RECEIPT, sometimes a purchase in «Разходи» — and asking for them
 * one dialog at a time is why practically every lot in the product had no price.
 * Here they are one call and ONE transaction, built from the write halves the
 * separate forms use (`createItemOn`, `createLotOn`, `writeCostEntryOn`), so a
 * delivery cannot be half recorded and the two ways in cannot drift.
 *
 * The locks are taken in the order every stock write has: the key, the ledger,
 * and only then anything that audits. The ledger lock comes before the first
 * READ, because the free lot number of the day and the on-hand «before» are both
 * read-then-write.
 */
import { Prisma } from '@prisma/client';
import type { z } from 'zod';
import type { RequestContext } from '../types';
import type { ReceiveDeliveryFields } from '../schemas/inventory.schemas';
import { assertCanWrite } from '../policies/common';
import { assertModuleEnabled } from './modules';
import { createItemOn } from './catalog';
import { createLotOn, requireStorageLocation } from './inventory';
import { prepareCostEntry, writeCostEntryOn } from './cost-entry';
import { STOCK_REVERSAL_TX } from './stock-consumption';
import type { SettledUses } from './stock-use-sync';
import { InventoryRepository } from '../repositories/InventoryRepository';
import { CostEntryRepository } from '../repositories/CostEntryRepository';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { lockReplayKey } from '@/lib/db/replay-lock';
import { lockStockLedger } from '@/lib/inventory/stock-ledger';
import { costCategoryForItem } from '@/lib/grain/consumption-category';
import { keyReused } from '@/lib/http/idempotency-key';
import { requestDigest } from '@/lib/http/request-digest';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { lostInRounding, storedUnitCost } from '@/lib/inventory/stored-unit-cost';
import { canConvert, convert } from '@/lib/units/unit-conversion';
import { MAX_MONEY, MAX_STOCK_QUANTITY } from '@/lib/schemas/column-limits';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { AppError, codedBadRequest, codedNotFound } from '@/lib/errors/types';

export type ReceiveDeliveryInput = z.infer<typeof ReceiveDeliveryFields>;

export interface ReceiveDeliveryResult {
    item: {
        id: string;
        name: string;
        category: string;
        unit: { id: string; key: string; symbol: string };
        /** True when this delivery is what put the product in the catalogue. */
        created: boolean;
    };
    lot: { id: string; lotCode: string; quantity: number; unitCostAmount: number | null };
    /** Of the PRODUCT, over its live lots, in its own unit. */
    onHandBefore: number;
    onHandAfter: number;
    /**
     * Uses recorded before this delivery that had no stock to come off, and came
     * off it now. In the product's unit, and already out of `onHandAfter`.
     */
    settledUses: SettledUses | null;
    costEntryId: string | null;
}

interface UnitRef {
    id: string;
    key: string;
    symbol: string;
}

/** Two saves of a GENERATED code can meet a hand-typed one; each retry reads the codes again. */
const LOT_CODE_ATTEMPTS = 3;

export async function receiveDelivery(
    ctx: RequestContext,
    input: ReceiveDeliveryInput,
    idempotencyKey?: string | null,
): Promise<ReceiveDeliveryResult> {
    assertCanWrite(ctx);
    // Here and not in the route: whoever else calls this must not write a cost
    // for a farm that `POST /grain/costs` would refuse.
    if (input.recordPurchase) await assertModuleEnabled(ctx, 'GRAIN');

    for (let attempt = 1; ; attempt++) {
        try {
            return await receiveOnce(ctx, input, idempotencyKey ?? null);
        } catch (err) {
            // Outside the transaction, because the failed INSERT ended it.
            const generatedCodeTaken =
                typedLotCode(input) === null && err instanceof AppError && err.code === 'LOT_CODE_ALREADY_EXISTS';
            if (!generatedCodeTaken || attempt === LOT_CODE_ATTEMPTS) throw err;
        }
    }
}

/** The batch number that was typed, or null when there is none to use: `<b></b>` is not one. */
function typedLotCode(input: ReceiveDeliveryInput): string | null {
    return sanitizePlainText(input.lotCode?.trim() ?? '').trim() || null;
}

async function receiveOnce(ctx: RequestContext, input: ReceiveDeliveryInput, key: string | null) {
    // `false` is what the wire means by leaving it out.
    const digest = key
        ? requestDigest('receipt', { ...input, recordPurchase: input.recordPurchase || undefined })
        : null;

    return runInTenantContext(ctx, async (db): Promise<ReceiveDeliveryResult> => {
        if (key) {
            await lockReplayKey(db, ctx.tenantId, key);
            const recorded = await findRecorded(db, ctx, key);
            if (recorded) {
                // A lot with no digest was not recorded by this call.
                if (recorded.requestDigest !== digest) throw keyReused();
                return replay(db, ctx, input, key, recorded);
            }
        }
        await lockStockLedger(db, ctx);

        const itemId = input.newItem ? (await createItemOn(db, ctx, input.newItem)).id : input.itemId;
        const item = itemId ? await InventoryRepository.getItem(db, ctx, itemId) : null;
        if (!item) throw codedNotFound('PRODUCT_NOT_FOUND', 'That product was not found.');
        const unit = item.defaultUnit;

        const { quantity, unitCost, total } = await inProductUnit(db, input, unit);
        if (input.recordPurchase && !total) {
            throw codedBadRequest('PURCHASE_NEEDS_PRICE', 'A purchase needs a price above zero.');
        }
        const place = input.locationId ? await requireStorageLocation(db, ctx, input.locationId) : null;
        const supplier = input.supplier ? sanitizePlainText(input.supplier.trim()) || null : null;
        const receivedAt = input.receivedAt ? new Date(input.receivedAt) : new Date();
        const day = dayKeyInTz(receivedAt, FARM_TIME_ZONE);

        const onHandBefore = await onHandOf(db, ctx, item.id, unit);
        const lot = await createLotOn(db, ctx, item, {
            lotCode: typedLotCode(input) ?? (await nextLotCode(db, ctx, item.id, day)),
            locationId: place?.id ?? null,
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
            receivedAt,
            unitCostAmount: unitCost,
            unitCostCurrency: unitCost === null ? null : 'EUR',
            initialQuantity: quantity,
            receiptCost: total,
            occurredAt: receivedAt,
            supplier,
            clientMutationId: key,
            requestDigest: digest,
        });

        let costEntryId: string | null = null;
        if (input.recordPurchase && total) {
            // TARGET with no crop and no field: a purchase is money that left
            // the farm. What a crop cost is read from what was USED on it, so a
            // crop named here would be charged twice for one bag. `itemId` is
            // what lets a product show its purchases — see `CostEntry.itemId`.
            const purchase = {
                category: costCategoryForItem(item.category),
                amount: total,
                currency: 'EUR',
                incurredOn: day,
                supplier,
                itemId: item.id,
                allocationBasis: 'TARGET' as const,
            };
            const entry = await writeCostEntryOn(
                db, ctx, purchase, prepareCostEntry(purchase), key ? purchaseKey(key) : null,
            );
            costEntryId = entry.id;
        }

        return answer({
            item: { ...item, unit, created: Boolean(input.newItem) },
            lot, quantity, unitCost, onHandBefore, costEntryId,
            settled: lot.settled,
        });
    }, STOCK_REVERSAL_TX);
}

/** Derived, so the purchase cannot be recorded twice either. `:` is not in a client's key. */
function purchaseKey(key: string): string {
    return `${key}:purchase`;
}

/** Everything the answer says, in one place, so a re-send is answered in the same shape. */
function answer(parts: {
    item: { id: string; name: string; category: string; unit: UnitRef; created: boolean };
    lot: { id: string; lotCode: string };
    quantity: number;
    unitCost: number | null;
    onHandBefore: Prisma.Decimal;
    settled: SettledUses | null;
    costEntryId: string | null;
}): ReceiveDeliveryResult {
    const { item, lot, quantity, unitCost, onHandBefore, settled, costEntryId } = parts;
    return {
        item: {
            id: item.id,
            name: item.name,
            category: item.category,
            unit: { id: item.unit.id, key: item.unit.key, symbol: item.unit.symbol },
            created: item.created,
        },
        lot: { id: lot.id, lotCode: lot.lotCode, quantity, unitCostAmount: unitCost },
        onHandBefore: onHandBefore.toDecimalPlaces(4).toNumber(),
        onHandAfter: onHandBefore.plus(quantity).minus(settled?.quantity ?? 0).toDecimalPlaces(4).toNumber(),
        settledUses: settled,
        costEntryId,
    };
}

// ─── The re-send ───────────────────────────────────────────────────

async function findRecorded(db: PrismaTx, ctx: RequestContext, key: string) {
    // No `deletedAt` filter: a delivery recorded and since removed was still
    // recorded, and a re-send must not record it again.
    return db.inventoryLot.findFirst({
        where: { tenantId: ctx.tenantId, clientMutationId: key },
        select: {
            id: true,
            lotCode: true,
            requestDigest: true,
            attributesJson: true,
            item: { select: { id: true, name: true, category: true } },
            unit: { select: { id: true, key: true, symbol: true } },
            // The opening RECEIPT: the first movement the lot ever had.
            transactions: { orderBy: { createdAt: 'asc' }, take: 1, select: { createdAt: true } },
        },
    });
}

/**
 * The first answer again, without a stored copy of it.
 *
 * The body is the same (the digest says so), so the converted quantity and price
 * are the same; the unit is the LOT's, which never changes, not the product's,
 * which can; and the on-hand «before» is the ledger up to that receipt. So stock
 * that moved and a price corrected since do not alter what is repeated.
 */
async function replay(
    db: PrismaTx,
    ctx: RequestContext,
    input: ReceiveDeliveryInput,
    key: string,
    recorded: NonNullable<Awaited<ReturnType<typeof findRecorded>>>,
): Promise<ReceiveDeliveryResult> {
    const { quantity, unitCost } = await inProductUnit(db, input, recorded.unit);
    const purchase = input.recordPurchase
        ? await CostEntryRepository.findByClientMutationId(db, ctx, purchaseKey(key))
        : null;
    return answer({
        item: { ...recorded.item, unit: recorded.unit, created: Boolean(input.newItem) },
        lot: recorded,
        quantity,
        unitCost,
        onHandBefore: await onHandOf(db, ctx, recorded.item.id, recorded.unit, recorded.transactions[0]?.createdAt),
        settled: storedSettledUses(recorded.attributesJson),
        costEntryId: purchase?.id ?? null,
    });
}

/** What `createLotOn` kept on the lot, or null. */
function storedSettledUses(attributesJson: unknown): SettledUses | null {
    const stored = (attributesJson as { settledUses?: Partial<SettledUses> } | null)?.settledUses;
    return typeof stored?.count === 'number' && typeof stored.quantity === 'number'
        ? { count: stored.count, quantity: stored.quantity }
        : null;
}

// ─── Amounts ───────────────────────────────────────────────────────

/**
 * What was typed, in the unit the product is kept in: 100 kg at 0.80 €/kg of a
 * product kept in tonnes is 0.1 t at 800 €/t.
 *
 * `total` is what the receipt and the purchase carry: the typed total itself, or
 * the typed quantity × the typed price — never re-multiplied from the rounded
 * price per unit, which is how a 100 € delivery of 3 kg becomes 99.99 €.
 *
 * Decimals and not floats, because these are the figures somebody checks against
 * an invoice.
 */
async function inProductUnit(
    db: PrismaTx,
    input: ReceiveDeliveryInput,
    unit: UnitRef,
): Promise<{ quantity: number; unitCost: number | null; total: number | null }> {
    const factor = await factorTo(db, input.unitId ?? unit.id, unit);
    const exactQuantity = new Prisma.Decimal(input.quantity).times(factor);
    const quantity = exactQuantity.toDecimalPlaces(4);
    // Four decimals of a tonne are 100 g. Past them the column would store a
    // different delivery from the one typed, so it is refused, not rounded.
    if (lostInRounding(exactQuantity, quantity) || quantity.gt(MAX_STOCK_QUANTITY)) {
        throw codedBadRequest(
            'DELIVERY_QUANTITY_OUT_OF_RANGE',
            'That quantity is too small or too large for the unit the product is kept in.',
        );
    }

    const typedTotal = input.totalCostAmount ?? null;
    const typedUnitCost = input.unitCostAmount ?? null;
    if (typedTotal === null && typedUnitCost === null) {
        return { quantity: quantity.toNumber(), unitCost: null, total: null };
    }
    const total = (
        typedTotal !== null
            ? new Prisma.Decimal(typedTotal)
            : new Prisma.Decimal(input.quantity).times(typedUnitCost!)
    ).toDecimalPlaces(2);
    const exactUnitCost =
        typedUnitCost !== null
            ? new Prisma.Decimal(typedUnitCost).dividedBy(factor)
            : total.dividedBy(exactQuantity);
    const unitCost = storedUnitCost(exactUnitCost);
    if (total.gt(MAX_MONEY)) {
        throw codedBadRequest(
            'DELIVERY_COST_OUT_OF_RANGE',
            'That price is too small or too large for the unit the product is kept in.',
        );
    }
    return { quantity: quantity.toNumber(), unitCost, total: total.toNumber() };
}

/** How many product units one typed unit is. */
async function factorTo(db: PrismaTx, fromUnitId: string, to: UnitRef): Promise<number> {
    // By id first: a unit the conversion table does not know still equals itself.
    if (fromUnitId === to.id) return 1;
    const from = await db.unit.findUnique({ where: { id: fromUnitId }, select: { key: true } });
    if (!from || !canConvert(from.key, to.key)) {
        throw codedBadRequest(
            'DELIVERY_UNIT_NOT_CONVERTIBLE',
            'That unit cannot be converted to the unit the product is kept in.',
        );
    }
    return convert(1, from.key, to.key);
}

/**
 * The product's stock in its own unit. Lots keep the unit they were created in,
 * so a product moved from kilograms to tonnes has both; one that was moved from
 * kilograms to litres has lots that cannot be added at all, and those are left
 * out rather than added as if a kilogram were a litre.
 */
async function onHandOf(db: PrismaTx, ctx: RequestContext, itemId: string, unit: UnitRef, before?: Date) {
    const sums = await InventoryRepository.onHandByUnit(db, ctx, itemId, before);
    return sums.reduce((sum, s) => {
        if (s.unitId === unit.id) return sum.plus(s.quantity);
        return canConvert(s.unitKey, unit.key)
            ? sum.plus(s.quantity.times(convert(1, s.unitKey, unit.key)))
            : sum;
    }, new Prisma.Decimal(0));
}

/**
 * `2026-05-04 · 2` — the day it arrived and which delivery of this product that
 * day it was. A name a person can say, for a batch that came without one.
 *
 * The highest number used + 1 and not a count, so removing a lot never hands its
 * number to the next one. Read under the ledger lock.
 */
async function nextLotCode(db: PrismaTx, ctx: RequestContext, itemId: string, day: string): Promise<string> {
    const prefix = `${day} · `;
    const used = (await InventoryRepository.lotCodesStartingWith(db, ctx, itemId, prefix))
        .map((code) => code.slice(prefix.length))
        .filter((n) => /^\d{1,6}$/.test(n))
        .map(Number);
    return `${prefix}${Math.max(0, ...used) + 1}`;
}
