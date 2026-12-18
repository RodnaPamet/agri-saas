/**
 * How steep a parcel is (roadmap step 3, #3521), from the Copernicus GLO-30
 * elevation model held in our own database (owner 2026-12-18).
 *
 * Terrain facts only: the parcel's slope as an average, a median and a 90th
 * percentile, and the share of its area in each band of BOTH orders —
 * ДЗЕС in percent, the nitrate programme in degrees. What those bands MEAN
 * for a given parcel (which strip, which nitrogen rule) is applied where the
 * answers meet, in the compliance step; this read does not decide it.
 *
 * Two honesty rules:
 *   - No elevation under the parcel is `unknown`, never a guessed slope. It
 *     says WHICH unknown (#3549): `elevation-pending` when the tile under the
 *     parcel has not been fetched yet — the daily `dem-tile-sync` job fetches
 *     it, so the answer fills in by itself — and `no-elevation` when the model
 *     has no ground there (open sea) or no pixel falls inside the outline.
 *   - A parcel of a handful of ~26 m pixels says it is `lowConfidence`: one
 *     tree line on its edge can move the answer, and the model is a SURFACE
 *     model, so trees and buildings read as terrain.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';
import { parcelSlopeSql } from '@/lib/db/geo';
import { DEM_ATTRIBUTION, demTilesForBox } from '@/lib/terrain/dem-tiles';
import { SLOPE_MIN_PIXELS, slopeBands, slopePercent, type SlopeBands } from '@/lib/regulatory/slope-bands';

export interface ParcelSlope {
    parcelId: string;
    status: 'measured' | 'unknown';
    unknownReason: SlopeUnknownReason | null;
    /** The outline's bounding box, WGS84 — which half of the country it is in, for the winter ban. */
    box: { west: number; south: number; east: number; north: number } | null;
    /**
     * Where a map puts the slope label: the centre of the largest circle that
     * fits inside the outline — always inside it, unlike a centroid.
     */
    labelPoint: { lon: number; lat: number } | null;
    meanDeg: number | null;
    medianDeg: number | null;
    p90Deg: number | null;
    meanPct: number | null;
    medianPct: number | null;
    bands: SlopeBands | null;
    pixels: number | null;
    /** The pixel edge, metres, after reprojection (~26 m). */
    pixelM: number | null;
    lowConfidence: boolean;
    attribution: string;
}

interface SlopeRow {
    hasOutline: boolean;
    west: number | null;
    south: number | null;
    east: number | null;
    north: number | null;
    labelLon: number | null;
    labelLat: number | null;
    pixels: number | null;
    meanDeg: number | null;
    medianDeg: number | null;
    p90Deg: number | null;
    pixelM: number | null;
    classes: Array<{ cls: number; n: number }>;
}

export type SlopeUnknownReason = 'no-outline' | 'elevation-pending' | 'no-elevation';

const r1 = (n: number) => Math.round(n * 10) / 10;

export async function getParcelSlope(ctx: RequestContext, parcelId: string): Promise<ParcelSlope> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');

        const unknown = (
            reason: SlopeUnknownReason,
            box: ParcelSlope['box'] = null,
            labelPoint: ParcelSlope['labelPoint'] = null,
        ): ParcelSlope => ({
            parcelId,
            status: 'unknown',
            unknownReason: reason,
            box,
            labelPoint,
            meanDeg: null,
            medianDeg: null,
            p90Deg: null,
            meanPct: null,
            medianPct: null,
            bands: null,
            pixels: null,
            pixelM: null,
            lowConfidence: false,
            attribution: DEM_ATTRIBUTION,
        });

        const [row] = await db.$queryRaw<SlopeRow[]>(parcelSlopeSql(ctx.tenantId, parcelId));
        if (!row || !row.hasOutline) return unknown('no-outline');
        const box = { west: Number(row.west), south: Number(row.south), east: Number(row.east), north: Number(row.north) };
        const labelPoint =
            row.labelLon === null || row.labelLat === null ? null : { lon: Number(row.labelLon), lat: Number(row.labelLat) };

        // Every tile under the parcel must be loaded: a parcel straddling a
        // tile edge with one half missing would be measured on half of itself.
        // A tile with no row has not been fetched yet; one recorded `absent`
        // was asked for and the model has none (open sea).
        const tiles = demTilesForBox(box.west, box.south, box.east, box.north);
        const rows = await db.demTile.findMany({ where: { tileKey: { in: tiles } }, select: { tileKey: true, absent: true } });
        if (rows.length < tiles.length) return unknown('elevation-pending', box, labelPoint);
        if (rows.some((t) => t.absent)) return unknown('no-elevation', box, labelPoint);

        const pixels = row.pixels === null ? 0 : Number(row.pixels);
        if (pixels === 0 || row.meanDeg === null || row.medianDeg === null) return unknown('no-elevation', box, labelPoint);

        const classes: Record<number, number> = {};
        for (const c of row.classes ?? []) classes[Number(c.cls)] = Number(c.n);
        const meanDeg = Number(row.meanDeg);
        const medianDeg = Number(row.medianDeg);

        return {
            parcelId,
            status: 'measured',
            unknownReason: null,
            box,
            labelPoint,
            meanDeg: r1(meanDeg),
            medianDeg: r1(medianDeg),
            p90Deg: row.p90Deg === null ? null : r1(Number(row.p90Deg)),
            meanPct: slopePercent(meanDeg),
            medianPct: slopePercent(medianDeg),
            bands: slopeBands(classes),
            pixels,
            pixelM: row.pixelM === null ? null : r1(Number(row.pixelM)),
            lowConfidence: pixels < SLOPE_MIN_PIXELS,
            attribution: DEM_ATTRIBUTION,
        };
    });
}
