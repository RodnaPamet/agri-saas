/**
 * Which sprays stand in the way of a harvest (#4036; owner, 2026-12-27). A
 * WARNING: nothing here refuses, because the harvest being recorded has often
 * happened already.
 *
 * Read from the treatment lines of the diary and of the finished tasks. The
 * period is the one captured with the treatment, and the product's own only for a
 * line from before it was, as the ДНЕВНИК prints it (#1775).
 *
 * @module usecases/waiting-period
 */
import { dayKeyInTz, FARM_TIME_ZONE, farmDayRange } from '@/lib/calendar-day-key';
import { addDays, LONGEST_PERIOD_DAYS, waitingOn, type WaitingPeriods } from '@/lib/agriculture/waiting-period';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';

import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';

export interface HarvestPlace {
    parcelIds?: readonly string[];
    /** A block: every parcel in it. */
    locationIds?: readonly string[];
}

/** The sprayings on these parcels up to a day, newest first, from a year before `first` on. */
export async function spraysBefore(db: PrismaTx, ctx: RequestContext, place: HarvestPlace, day: string, first = day) {
    const parcelIds = [...new Set(place.parcelIds ?? [])];
    const locationIds = [...new Set(place.locationIds ?? [])];
    if (parcelIds.length + locationIds.length === 0) return [];
    const lines = await db.operationParcel.findMany({
        where: {
            tenantId: ctx.tenantId,
            status: 'DONE',
            completedAt: { gte: farmDayRange(addDays(first, -LONGEST_PERIOD_DAYS)).start, lt: farmDayRange(day).end },
            task: { deletedAt: null },
            parcel: { deletedAt: null },
            productItemId: { not: null },
            AND: [
                { OR: [{ parcelId: { in: parcelIds } }, { parcel: { locationId: { in: locationIds } } }] },
                // A fertiliser or a seed has none, unless one was typed.
                { OR: [{ task: { operationType: 'SPRAY' } }, { quarantinePeriodDays: { not: null } }] },
            ],
        },
        orderBy: [{ completedAt: 'desc' }, { id: 'asc' }],
        select: {
            id: true,
            parcelId: true,
            completedAt: true,
            quarantinePeriodDays: true,
            doseValue: true,
            doseUnit: { select: { key: true } },
            task: { select: { operationType: true } },
            parcel: { select: { name: true, displayName: true, cropType: true } },
            product: { select: { name: true, pppRegistrationNo: true, category: true, quarantinePeriodDays: true } },
            logEntries: { select: { id: true }, where: { deletedAt: null }, take: 1 },
        },
        // guardrail-allow: unbounded — a year's sprays on the parcels asked
        // about; a cut could hide the one that forbids the harvest.
    });
    return lines.flatMap((line) => (line.completedAt && line.product ? [{
        id: line.id,
        entryId: line.logEntries[0]?.id ?? null,
        parcelId: line.parcelId,
        parcel: line.parcel.displayName?.trim() || line.parcel.name,
        cropType: line.parcel.cropType,
        product: line.product.name,
        pppRegistrationNo: line.product.pppRegistrationNo,
        isSpray: line.task.operationType === 'SPRAY' && line.product.category === 'PESTICIDE',
        dose: line.doseValue !== null && line.doseUnit ? { value: Number(line.doseValue), unit: line.doseUnit.key } : null,
        sprayedOn: dayKeyInTz(line.completedAt, FARM_TIME_ZONE),
        periodDays: line.quarantinePeriodDays ?? line.product.quarantinePeriodDays ?? null,
    }] : []));
}

export async function waitingPeriods(ctx: RequestContext, place: HarvestPlace, day: string): Promise<WaitingPeriods> {
    assertCanRead(ctx);
    return waitingOn(day, await runInTenantContext(ctx, (db) => spraysBefore(db, ctx, place, day)));
}
