/**
 * What saving a treatment WOULD take from the store and what it would cost
 * (#4007), for the last step before it is saved.
 *
 * Read and not reserved: `stock-use-sync.ts` decides again when the record is
 * saved, by the same rule (`chooseLots`) over the same lots (`lotsFor`), so the
 * two can differ only by what happened in between. The farm's settings are asked
 * in the same order as there.
 *
 * One use of the whole treated area, where saving posts one for each parcel. The
 * parcels are of one day, so they come off the lots in the same order, and the
 * sum is the same.
 *
 * For a correction (#4010) the treatment's open uses are given back first, as
 * `syncInputConsumption` does it: a use that is on the ledger stays in step
 * whatever the settings say today, and one from before the count comes off the
 * record and not off the shelf (`splitByCount`).
 *
 * @module usecases/stock-use-preview
 */
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';
import { EXCHANGE_CURRENCY } from '@/lib/exchange/currency';
import { chooseLots } from '@/lib/inventory/choose-lots';
import type { StockUsePreview } from '@/lib/inventory/record-stock';
import { resolveEnabledModules } from '@/lib/modules';
import { appliedQuantityInUnit } from '@/lib/units/applied-quantity';
import { convert } from '@/lib/units/unit-conversion';

import { assertCanWrite } from '../policies/common';
import { ModuleSettingsRepository } from '../repositories/ModuleSettingsRepository';
import type { RequestContext } from '../types';
import { countDay, movementsOfUse, splitByCount } from './stock-consumption';
import { lotsFor } from './stock-use-sync';

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
const cents = (n: number) => Math.round(n * 100) / 100;

const nothing = (status: StockUsePreview['status']): StockUsePreview => ({
    status, used: null, before: null, after: null, unit: null, cost: null, earlier: null, returned: [],
});

/** What a treatment has on the ledger now, for its correction. */
async function openUsesOf(db: PrismaTx, ctx: RequestContext, treatmentGroupId: string) {
    const lines = await db.operationParcel.findMany({
        where: { tenantId: ctx.tenantId, status: 'DONE', task: { treatmentGroupId, deletedAt: null } },
        select: { id: true },
        // guardrail-allow: unbounded — the parcels of one treatment.
    });
    const lineIds = lines.map((line) => line.id);
    const entries = await db.logEntry.findMany({
        where: { tenantId: ctx.tenantId, operationParcelId: { in: lineIds }, type: 'INPUT_APPLICATION' },
        select: { id: true },
        // guardrail-allow: unbounded — one entry for each of them.
    });
    const uses = await movementsOfUse(db, ctx, { logEntryIds: entries.map((entry) => entry.id), lineIds });
    return uses.filter((use) => !use.reversed);
}

type Lot = NonNullable<ReturnType<Awaited<ReturnType<typeof lotsFor>>['byId']['get']>>;

/** One line for each product and unit. */
function goingBack(back: { lot: Lot; quantity: number }[], names: ReadonlyMap<string, string>): StockUsePreview['returned'] {
    const sums = new Map<string, StockUsePreview['returned'][number]>();
    for (const { lot, quantity } of back) {
        const key = `${lot.itemId} ${lot.unit.key}`;
        const sum = sums.get(key)?.quantity ?? 0;
        sums.set(key, { product: names.get(lot.itemId) ?? '', quantity: round4(sum + quantity), unit: lot.unit });
    }
    return [...sums.values()];
}

export async function previewStockUse(
    ctx: RequestContext,
    use: {
        itemId: string;
        doseValue: number;
        /** `Unit.key` of the dose. */
        doseUnitKey: string;
        areaHa: number;
        /** The day of the treatment, `YYYY-MM-DD` on the farm. */
        day: string;
        /** The treatment being corrected: what it has taken goes back first. */
        correcting?: string;
    },
): Promise<StockUsePreview> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const [item, tenant, moduleSettings, doseUnit] = await Promise.all([
            db.item.findFirst({ where: { id: use.itemId, tenantId: ctx.tenantId, deletedAt: null }, select: { id: true } }),
            db.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId }, select: { stockUseFrom: true } }),
            ModuleSettingsRepository.get(db, ctx),
            db.unit.findFirst({ where: { key: use.doseUnitKey }, select: { key: true, measure: true } }),
        ]);
        if (!item) throw codedNotFound('PRODUCT_NOT_FOUND', 'That product was not found.');

        const startDay = countDay(tenant.stockUseFrom);
        const open = use.correcting === undefined ? [] : await openUsesOf(db, ctx, use.correcting);
        if (open.length === 0) {
            if (startDay !== null && use.day < startDay) return nothing('BEFORE_START');
            if (!resolveEnabledModules(moduleSettings).includes('INVENTORY')) return nothing('MODULE_OFF');
            if (startDay === null) return nothing('DIARY_OFF');
        }

        const lots = await lotsFor(db, ctx, [{ productItemId: item.id }], open);
        const ofItem = lots.ofItem.get(item.id) ?? [];
        const onHand = new Map([...lots.byId].map(([id, lot]) => [id, Number(lot.quantityOnHand)]));
        const inStore = new Map(onHand);
        const back = splitByCount(open, startDay).changesStock.map((movement) => ({
            lot: lots.byId.get(movement.lotId)!,
            quantity: -Number(movement.quantityDelta),
        }));
        for (const { lot, quantity } of back) onHand.set(lot.id, round4((onHand.get(lot.id) ?? 0) + quantity));
        const products = back.length === 0 ? [] : await db.item.findMany({
            where: { tenantId: ctx.tenantId, id: { in: [...new Set(back.map(({ lot }) => lot.itemId))] } },
            select: { id: true, name: true },
            // guardrail-allow: unbounded — the products of one treatment.
        });
        const names = new Map(products.map((product) => [product.id, product.name]));
        const returned = (isGone: (itemId: string) => boolean) =>
            goingBack(back.filter(({ lot }) => isGone(lot.itemId)), names);
        // The record moves to before the count: what it took goes back, and the count stands.
        if (startDay !== null && use.day < startDay) return { ...nothing('BEFORE_START'), returned: returned(() => true) };

        const amountIn = (unitKey: string) =>
            appliedQuantityInUnit(
                { doseValue: use.doseValue, doseUnit: doseUnit ?? undefined, treatedAreaHa: use.areaHa, parcelAreaHa: null },
                unitKey,
            );
        const choice = chooseLots({
            lots: ofItem,
            onHand,
            day: use.day,
            dayOf: lots.receiptDay,
            amountIn,
        });
        if (choice.kind !== 'TAKEN') return { ...nothing(choice.kind), returned: returned(() => true) };

        const taken = choice.shares.map((share) => ({ ...share, lot: lots.byId.get(share.lotId)! }));
        const { unit } = taken[0].lot;
        const inUnit = (quantity: number, lot: { unit: { key: string } }) => convert(quantity, lot.unit.key, unit.key);
        const used = round4(taken.reduce((sum, s) => sum + inUnit(s.quantity, s.lot), 0));
        // Over every lot the product has, as the store's own page adds them up.
        const before = round4(
            ofItem.reduce((sum, lot) => sum + convert(inStore.get(lot.id) ?? 0, lot.unitKey, unit.key), 0),
        );
        const own = open.filter((movement) => lots.byId.get(movement.lotId)!.itemId === item.id);
        const givenBack = back.filter(({ lot }) => lot.itemId === item.id).reduce((sum, b) => sum + inUnit(b.quantity, b.lot), 0);
        const earlier = own.length === 0 ? null : {
            used: round4(own.reduce((sum, m) => sum - inUnit(Number(m.quantityDelta), lots.byId.get(m.lotId)!), 0)),
            cost: own.every((m) => m.costAmount !== null && m.costCurrency === EXCHANGE_CURRENCY)
                ? cents(own.reduce((sum, m) => sum + Math.abs(Number(m.costAmount)), 0))
                : null,
        };
        // The same product, amount and day: the ledger is right already, and stays on the lots it is on.
        const isSame = earlier !== null && own.length === open.length && Math.abs(earlier.used - used) < 1e-3
            && own.every((m) => dayKeyInTz(m.occurredAt, FARM_TIME_ZONE) === use.day);
        if (isSame) {
            return { status: before < 0 ? 'SHORT' : 'DEDUCTED', used, before, after: before, unit, cost: earlier.cost, earlier, returned: [] };
        }
        const after = round4(before + givenBack - used);
        // A part without a price makes the whole one unknown: a smaller sum would read as the cost.
        const priced = taken.every((s) => s.lot.unitCostAmount !== null && s.lot.unitCostCurrency === EXCHANGE_CURRENCY);
        return {
            status: after < 0 ? 'SHORT' : 'DEDUCTED',
            used,
            before,
            after,
            unit,
            cost: priced ? cents(taken.reduce((sum, s) => sum + cents(s.quantity * Number(s.lot.unitCostAmount)), 0)) : null,
            earlier,
            returned: returned((itemId) => itemId !== item.id),
        };
    });
}
