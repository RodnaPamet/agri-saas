/**
 * A guidance line across the slope (#3615, roadmap step 7; owner
 * 2026-12-19): on a parcel whose median slope is over 10 % (ДЗЕС 5, the
 * «Какво важи» threshold), a straight AB line at right angles to the field's
 * main downhill direction — the anti-erosion direction to work in — given IN
 * ADDITION to the edge line, so the driver chooses.
 *
 * Not offered when the field has no single downhill direction
 * (`MIN_CONSISTENCY`): on a dome or a bowl a straight "contour" line means
 * nothing.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { parcelContourLineSql } from '@/lib/db/geo';
import { DZES5_SLOPE_PCT } from '@/lib/regulatory/bg-land-rules';

/** Below this mean resultant length the slope has no main direction. */
export const MIN_CONSISTENCY = 0.5;

export interface ContourLine {
    a: [number, number];
    b: [number, number];
    lengthM: number;
    /** Along the contour, A → B, degrees from north. */
    headingDeg: number;
    /** The field's main downhill direction, degrees from north. */
    downhillDeg: number;
    medianPct: number;
}

interface Row {
    medianDeg: number | null;
    downhillDeg: number | null;
    consistency: number | null;
    aLon: number | null;
    aLat: number | null;
    bLon: number | null;
    bLat: number | null;
    lengthM: number | null;
}

/** The line, or null: flat enough, no elevation, no single direction, or nothing inside. */
export async function getParcelContourLine(ctx: RequestContext, parcelId: string): Promise<ContourLine | null> {
    assertCanRead(ctx);
    const [r] = await runInTenantContext(ctx, (db) => db.$queryRaw<Row[]>(parcelContourLineSql(ctx.tenantId, parcelId)));
    if (!r || r.medianDeg === null || r.downhillDeg === null || r.aLon === null || r.bLon === null) return null;
    const medianPct = Math.tan((Number(r.medianDeg) * Math.PI) / 180) * 100;
    if (!(medianPct > DZES5_SLOPE_PCT)) return null;
    if (Number(r.consistency ?? 0) < MIN_CONSISTENCY) return null;
    const downhill = (Number(r.downhillDeg) + 360) % 360;
    return {
        a: [Number(r.aLon), Number(r.aLat)],
        b: [Number(r.bLon), Number(r.bLat)],
        lengthM: Number(r.lengthM),
        headingDeg: (downhill + 90) % 360,
        downhillDeg: downhill,
        medianPct,
    };
}
