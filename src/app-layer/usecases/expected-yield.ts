/**
 * What a farm expects a crop to yield this harvest year (#4085; owner,
 * 2026-12-28): one number for all its land with that crop. The calculator uses
 * it where no planting carries a yield of its own.
 */
import { haToDca } from '@/lib/agro/rate-calc';
import type { PrismaTx } from '@/lib/db-context';
import { runInTenantContext } from '@/lib/db-context';
import { codedBadRequest } from '@/lib/errors/types';
import { currentHarvestYear } from '@/lib/grain/harvest-year';
import {
    CANONICAL_COMMODITIES,
    isCanonicalCommodity,
    normalizeCommodity,
    type CanonicalCommodity,
} from '@/lib/market/commodity-vocabulary';

import { logEvent } from '../events/audit';
import { assertCanWrite } from '../policies/common';
import type { SetExpectedYieldInput } from '../schemas/grain.schemas';
import type { RequestContext } from '../types';

export interface ExpectedYield {
    commodity: CanonicalCommodity;
    /** The harvest it is for: from October on, next year's. */
    harvestYear: number;
    /** Null: none is entered. */
    kgPerDca: number | null;
}

/** Per hectare, by crop. The caller supplies the tenant transaction. */
export async function loadExpectedYields(
    db: PrismaTx,
    tenantId: string,
    harvestYear: number,
): Promise<Map<CanonicalCommodity, number>> {
    const rows = await db.cropYieldForecast.findMany({
        where: { tenantId, harvestYear },
        select: { commodityCanonical: true, yieldKgPerHa: true },
        take: CANONICAL_COMMODITIES.length,
    });
    return new Map(rows.flatMap((r) => (isCanonicalCommodity(r.commodityCanonical) ? [[r.commodityCanonical, Number(r.yieldKgPerHa)] as const] : [])));
}

/** Set, or clear with null, the expected yield of a crop for the current harvest year. */
export async function setExpectedYield(ctx: RequestContext, input: SetExpectedYieldInput): Promise<ExpectedYield> {
    assertCanWrite(ctx);
    const commodity = normalizeCommodity(input.commodity);
    if (commodity == null) throw codedBadRequest('EXPECTED_YIELD_UNKNOWN_CROP', 'No such crop.', { field: 'commodity' });
    const harvestYear = currentHarvestYear();
    const key = { tenantId: ctx.tenantId, harvestYear, commodityCanonical: commodity };
    return runInTenantContext(ctx, async (db) => {
        if (input.kgPerDca == null) {
            await db.cropYieldForecast.deleteMany({ where: key });
        } else {
            const yieldKgPerHa = haToDca(input.kgPerDca);
            await db.cropYieldForecast.upsert({
                where: { tenantId_harvestYear_commodityCanonical: key },
                create: { ...key, yieldKgPerHa },
                update: { yieldKgPerHa },
            });
        }
        await logEvent(db, ctx, {
            action: 'EXPECTED_YIELD_SET',
            entityType: 'CropYieldForecast',
            entityId: `${harvestYear}:${commodity}`,
            details: `Expected yield of ${commodity} for ${harvestYear}: ${input.kgPerDca ?? 'cleared'}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'CropYieldForecast', operation: 'updated', summary: 'Set the expected yield of a crop' },
        });
        return { commodity, harvestYear, kgPerDca: input.kgPerDca };
    });
}
