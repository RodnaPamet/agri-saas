/**
 * Low scrub on arable land (#3584, roadmap step 6c; owner 2026-12-19).
 *
 * Scrub under 2 m is invisible to the canopy map the landscape scan reads.
 * On arable land it shows in the NDVI months instead: a patch that stays
 * green in the months the rest of the field is bare (stubble, ploughed
 * ground). Such a patch is SUGGESTED in the landscape list as `LOW_SCRUB` —
 * worded as an area to check (abandonment, ДЗЕС 8г's invasives), never as a
 * ДЗЕС 8 feature to keep. The farmer confirms or deletes it there.
 *
 * Reads only what the nightly sweep stored (`ParcelNdviMonth`), never the
 * archive. A parcel needs at least two bare months to be judged: perennials,
 * pasture and meadow seldom have any, so they are not judged at all — which
 * is how "arable only" is decided without a land-use field.
 */
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '../types';
import { assertCanWrite } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { bareMonthCountSql, insertLandscapeFeatureSql, scrubCandidatesSql } from '@/lib/db/geo';

/**
 * The rule's numbers (owner chose 6c 2026-12-19; these are the defaults
 * proposed with it). NDVI: bare ground and stubble sit at 0.1–0.25, a
 * shrub's leaves at 0.5 and over.
 */
export const LOW_SCRUB_RULE = {
    /** Field median NDVI under this: a bare month. */
    bareMax: 0.3,
    /** A pixel at or over this in a bare month: green while the field is bare. */
    greenMin: 0.5,
    /** Kept clear of the field's edge and of the landscape features, metres. */
    edgeM: 10,
    /** Smallest area worth a row (owner 2026-12-19: few, practical rows). */
    minAreaM2: 1000,
    /** Bare months a parcel needs before it is judged at all. */
    minBareMonths: 2,
    /**
     * From this size an area is not a scrub patch but a PART of the field —
     * another crop, a meadow or an unused part — shown as `GREEN_PART`
     * (owner 2026-12-19, after the first night flagged 6.5 ha and 5.2 ha on
     * a 69 ha parcel that stayed green April–November).
     */
    greenPartMinM2: 10_000,
} as const;

/** The kinds this sweep writes; a rescan replaces its own suggestions of both. */
export const NDVI_SWEEP_KINDS = ['LOW_SCRUB', 'GREEN_PART'] as const;

export const LOW_SCRUB_SOURCE = 'sentinel2-ndvi-v1';

export interface LowScrubRun {
    status: 'scanned' | 'too-few-bare-months';
    bareMonths: number;
    suggested: number;
}

interface Row {
    geojson: string;
    areaM2: number;
    lengthM: number;
    widthM: number;
    greenMonths: number | bigint;
}

export async function scanParcelLowScrub(ctx: RequestContext, parcelId: string): Promise<LowScrubRun> {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const [{ n }] = await db.$queryRaw<Array<{ n: number | bigint }>>(bareMonthCountSql(ctx.tenantId, parcelId, LOW_SCRUB_RULE.bareMax));
        const bareMonths = Number(n);
        // Not judged: the earlier answer, if any, stands until there is data.
        if (bareMonths < LOW_SCRUB_RULE.minBareMonths) return { status: 'too-few-bare-months', bareMonths, suggested: 0 };

        const rows = await db.$queryRaw<Row[]>(scrubCandidatesSql(ctx.tenantId, parcelId, LOW_SCRUB_RULE));
        // A rescan replaces the suggestions only; what the farmer decided stays,
        // and the insert never brings a deleted one back.
        await db.landscapeFeature.deleteMany({ where: { tenantId: ctx.tenantId, parcelId, kind: { in: [...NDVI_SWEEP_KINDS] }, status: 'SUGGESTED' } });
        let suggested = 0;
        for (const r of rows) { // guardrail-allow: n+1 — one INSERT per area, a field has a handful
            suggested += await db.$executeRaw(
                insertLandscapeFeatureSql({
                    id: randomUUID(),
                    tenantId: ctx.tenantId,
                    parcelId,
                    kind: Number(r.areaM2) >= LOW_SCRUB_RULE.greenPartMinM2 ? 'GREEN_PART' : 'LOW_SCRUB',
                    geojson: r.geojson,
                    areaM2: Math.round(Number(r.areaM2) * 10) / 10,
                    lengthM: Math.round(Number(r.lengthM) * 10) / 10,
                    widthM: Math.round(Number(r.widthM) * 10) / 10,
                    // Unknown: under 2 m is all that is known.
                    maxHeightM: 0,
                    imageryDate: null,
                    source: LOW_SCRUB_SOURCE,
                }),
            );
        }
        return { status: 'scanned', bareMonths, suggested };
    }, { timeout: 30_000 });
}
