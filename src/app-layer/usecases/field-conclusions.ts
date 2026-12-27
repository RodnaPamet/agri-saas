/**
 * What follows for some fields on a day, with the records it rests on (#4041;
 * owner, 2026-12-27). The rules are `lib/rules`; this reads what they are given:
 * the year's sprayings, the harvests that are planned, and the БАБХ register.
 *
 * Only what is recorded is known to it: `CHECKED` is said beside every answer.
 *
 * @module usecases/field-conclusions
 */
import { addDays, UNKNOWN_FOR_DAYS } from '@/lib/agriculture/waiting-period';
import { dayKeyInTz, FARM_TIME_ZONE, farmDayRange } from '@/lib/calendar-day-key';
import { runInTenantContext, type PrismaTx } from '@/lib/db-context';
import { fieldConclusions, type FieldConclusions, type PlannedHarvestTask } from '@/lib/rules/field-conclusions';

import { assertCanRead } from '../policies/common';
import type { RequestContext } from '../types';

import { registerFor } from './register-check';
import { spraysBefore, type HarvestPlace } from './waiting-period';

/** Products of one answer looked up in the register. A field sees a handful in a season. */
const MOST_PRODUCTS = 40;
/** How far ahead a planned harvest is looked for. */
const PLANS_AHEAD_DAYS = 366;
const OPEN = ['OPEN', 'TRIAGED', 'IN_PROGRESS', 'BLOCKED'] as const;

export interface FieldConclusionsView extends FieldConclusions {
    /** The day of the register used. Null: none is loaded, so it was not compared. */
    registerOf: string | null;
}

async function plannedHarvests(db: PrismaTx, ctx: RequestContext, parcels: ReadonlyMap<string, string>, day: string): Promise<PlannedHarvestTask[]> {
    const parcelIds = [...parcels.keys()];
    const task = {
        tenantId: ctx.tenantId, deletedAt: null, status: { in: [...OPEN] },
        dueAt: { gte: farmDayRange(day).start, lt: farmDayRange(addDays(day, PLANS_AHEAD_DAYS)).end },
        OR: [{ operationType: 'HARVEST' as const }, { metadataJson: { path: ['farmTaskType'], equals: 'HARVESTING' } }],
    };
    const select = { id: true, title: true, dueAt: true } as const;
    const [links, lines] = await Promise.all([
        db.taskLink.findMany({
            where: {
                tenantId: ctx.tenantId, task,
                // A task on a whole block is on every field in it.
                OR: [{ entityType: 'PARCEL', entityId: { in: parcelIds } }, { entityType: 'LOCATION', entityId: { in: [...new Set(parcels.values())] } }],
            },
            select: { entityType: true, entityId: true, task: { select } },
            // guardrail-allow: unbounded — the open harvest tasks of these fields.
        }),
        db.operationParcel.findMany({
            where: { tenantId: ctx.tenantId, parcelId: { in: parcelIds }, status: 'PENDING', task },
            select: { parcelId: true, task: { select } },
            // guardrail-allow: unbounded — the same, for a job with its own parcels.
        }),
    ]);
    const plans = new Map<string, PlannedHarvestTask>();
    const add = (parcelId: string, { id, title, dueAt }: { id: string; title: string; dueAt: Date | null }) => {
        if (dueAt) plans.set(`${id}|${parcelId}`, { id, title, parcelId, day: dayKeyInTz(dueAt, FARM_TIME_ZONE) });
    };
    for (const { entityType, entityId, task: one } of links) {
        if (entityType === 'PARCEL') add(entityId, one);
        else for (const [parcelId, locationId] of parcels) if (locationId === entityId) add(parcelId, one);
    }
    for (const line of lines) add(line.parcelId, line.task);
    return [...plans.values()].sort((a, b) => a.day.localeCompare(b.day) || a.id.localeCompare(b.id));
}

export async function fieldConclusionsFor(ctx: RequestContext, place: HarvestPlace, day: string): Promise<FieldConclusionsView> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcels = await db.parcel.findMany({
            where: {
                tenantId: ctx.tenantId, deletedAt: null,
                OR: [{ id: { in: [...(place.parcelIds ?? [])] } }, { locationId: { in: [...(place.locationIds ?? [])] } }],
            },
            select: { id: true, locationId: true },
            // guardrail-allow: unbounded — the fields asked about, or those of the blocks asked about.
        });
        const ids = parcels.map((parcel) => parcel.id);
        const sprays = await spraysBefore(db, ctx, { parcelIds: ids }, day);
        const plans = ids.length === 0 ? [] : await plannedHarvests(db, ctx, new Map(parcels.map((p) => [p.id, p.locationId])), day);

        // The register is today's, so an older spraying is not judged by it.
        const lately = sprays.filter((s) => s.isSpray && addDays(s.sprayedOn, UNKNOWN_FOR_DAYS) > day);
        const products = [...new Map(lately.map((s) => [s.product, { productName: s.product, pppRegistrationNo: s.pppRegistrationNo }])).values()];
        const register = await registerFor(db, products.slice(0, MOST_PRODUCTS));
        const compared = new Set(products.slice(0, MOST_PRODUCTS).map((p) => p.productName));
        const recent = new Set(lately.map((s) => s.id));

        const answer = fieldConclusions(
            day,
            sprays.map((s) => ({
                id: s.id, entryId: s.entryId, parcelId: s.parcelId, parcel: s.parcel, product: s.product, day: s.sprayedOn, periodDays: s.periodDays,
                register: register && recent.has(s.id) && compared.has(s.product)
                    ? register.check({ productName: s.product, pppRegistrationNo: s.pppRegistrationNo, crop: s.cropType, dose: s.dose, periodDays: s.periodDays })
                        // An authorisation can have ended since.
                        .findings.filter((finding) => finding.code !== 'NOT_ACTIVE')
                    : [],
            })),
            plans,
        );
        return { ...answer, cut: answer.cut || products.length > MOST_PRODUCTS, registerOf: register?.of ?? null };
    });
}
