/**
 * The 12-month Sentinel-2 check on a parcel's landscape features (#3583,
 * roadmap step 6): does each still look like trees? Run after the parcel's
 * NDVI months are refreshed; it reads only what is stored, never the archive.
 */
import type { RequestContext } from '../types';
import { assertCanWrite } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { featureNdviMonthsSql } from '@/lib/db/geo';
import { checkFeature, type FeatureMonth, type SatelliteCheck } from '@/lib/regulatory/cleared-check';

export interface SatelliteCheckRun {
    features: number;
    clearedSuspect: number;
}

export async function checkParcelLandscapeFeatures(ctx: RequestContext, parcelId: string): Promise<SatelliteCheckRun> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const rows = await db.$queryRaw<Array<{ featureId: string; month: string; pixels: number | bigint; gridPixels: number | bigint; featureMedian: number | null; fieldMedian: number | null }>>(
            featureNdviMonthsSql(ctx.tenantId, parcelId),
        );
        const byFeature = new Map<string, FeatureMonth[]>();
        for (const r of rows) {
            const list = byFeature.get(r.featureId) ?? [];
            list.push({
                month: r.month,
                pixels: Number(r.pixels ?? 0),
                gridPixels: Number(r.gridPixels),
                featureMedian: r.featureMedian === null ? null : Number(r.featureMedian),
                fieldMedian: r.fieldMedian === null ? null : Number(r.fieldMedian),
            });
            byFeature.set(r.featureId, list);
        }
        // Features with no summer month at all are NO_DATA too, so the answer
        // is never left stale from an earlier year.
        const all = await db.landscapeFeature.findMany({
            // Low scrub (#3584) is judged by its own sweep, not as trees that may be cut.
            where: { tenantId: ctx.tenantId, parcelId, status: { not: 'DELETED' }, kind: { notIn: ['LOW_SCRUB', 'GREEN_PART'] } },
            select: { id: true },
            take: 2000, // a field holds tens; bounded for the guardrail
        });
        const now = new Date();
        let cleared = 0;
        for (const f of all) { // guardrail-allow: n+1 — one UPDATE per feature, a field has tens
            const r = checkFeature(byFeature.get(f.id) ?? []);
            if (r.check === 'CLEARED_SUSPECT') cleared++;
            await db.landscapeFeature.update({
                where: { id: f.id },
                data: { satelliteCheck: r.check satisfies SatelliteCheck, satelliteCheckedAt: now, satelliteMonths: r.months },
            });
        }
        return { features: all.length, clearedSuspect: cleared };
    }, { timeout: 30_000 });
}
