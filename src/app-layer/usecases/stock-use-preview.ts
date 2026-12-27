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
 * @module usecases/stock-use-preview
 */
import { runInTenantContext } from '@/lib/db-context';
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
import { countDay } from './stock-consumption';
import { lotsFor } from './stock-use-sync';

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;
const cents = (n: number) => Math.round(n * 100) / 100;

const nothing = (status: StockUsePreview['status']): StockUsePreview => ({
    status, used: null, before: null, after: null, unit: null, cost: null,
});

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
        if (startDay !== null && use.day < startDay) return nothing('BEFORE_START');
        if (!resolveEnabledModules(moduleSettings).includes('INVENTORY')) return nothing('MODULE_OFF');
        if (startDay === null) return nothing('DIARY_OFF');

        const lots = await lotsFor(db, ctx, [{ productItemId: item.id }], []);
        const ofItem = lots.ofItem.get(item.id) ?? [];
        const onHand = new Map([...lots.byId].map(([id, lot]) => [id, Number(lot.quantityOnHand)]));
        const choice = chooseLots({
            lots: ofItem,
            onHand,
            day: use.day,
            dayOf: lots.receiptDay,
            amountIn: (unitKey) =>
                appliedQuantityInUnit(
                    { doseValue: use.doseValue, doseUnit: doseUnit ?? undefined, treatedAreaHa: use.areaHa, parcelAreaHa: null },
                    unitKey,
                ),
        });
        if (choice.kind !== 'TAKEN') return nothing(choice.kind);

        const taken = choice.shares.map((share) => ({ ...share, lot: lots.byId.get(share.lotId)! }));
        const { unit } = taken[0].lot;
        const used = round4(taken.reduce((sum, s) => sum + convert(s.quantity, s.lot.unit.key, unit.key), 0));
        // Over every lot the product has, as the store's own page adds them up.
        const before = round4(
            ofItem.reduce((sum, lot) => sum + convert(onHand.get(lot.id) ?? 0, lot.unitKey, unit.key), 0),
        );
        const after = round4(before - used);
        // A part without a price makes the whole one unknown: a smaller sum would read as the cost.
        const priced = taken.every((s) => s.lot.unitCostAmount !== null && s.lot.unitCostCurrency === EXCHANGE_CURRENCY);
        return {
            status: after < 0 ? 'SHORT' : 'DEDUCTED',
            used,
            before,
            after,
            unit,
            cost: priced ? cents(taken.reduce((sum, s) => sum + cents(s.quantity * Number(s.lot.unitCostAmount)), 0)) : null,
        };
    });
}
