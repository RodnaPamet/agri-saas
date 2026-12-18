/**
 * Twelve months of Sentinel-2 NDVI per parcel (#3582, roadmap step 6; owner
 * 2026-12-18: our own pipeline from the public archive on AWS, not Earth
 * Engine). One scene a month — the clearest over the field — stored as a
 * 10 m NDVI raster, so the 12-month checks (cleared landscape features #3583,
 * low scrub #3584) read pixels rather than an average.
 *
 * Like the canopy scan, the network work holds no database connection: read
 * the plan, fetch, then write.
 */
import { randomUUID } from 'node:crypto';
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { parcelImageryBoxesSql, parcelNdviMonthsSql, upsertParcelNdviMonthSql } from '@/lib/db/geo';
import {
    SENTINEL2_ATTRIBUTION,
    ndviRasterHex,
    type NdviWindow,
    type Sentinel2Scene,
} from '@/lib/imagery/sentinel2';

/** Months kept: the last twelve full months and the current one. */
export const NDVI_MONTHS = 13;
/** A scene is used when at least this share of the field's window is clear. */
export const CLEAR_ENOUGH = 0.8;
/** Below `CLEAR_ENOUGH`, the clearest scene is still used down to this share. */
export const CLEAR_AT_LEAST = 0.5;
/** Scenes tried per month, least cloudy first. Each try costs one small SCL read. */
export const SCENES_PER_MONTH = 6;
/** A month with no clear scene is looked at again only while it is this recent. */
export const RECHECK_EMPTY_DAYS = 45;
const BUFFER_M = 20;

type UtmBox = { minX: number; minY: number; maxX: number; maxY: number };

export interface NdviDeps {
    searchScenes: (box: { west: number; south: number; east: number; north: number }, from: string, to: string) => Promise<Sentinel2Scene[]>;
    clearShareOver: (scene: Sentinel2Scene, box: UtmBox) => Promise<number>;
    readNdvi: (scene: Sentinel2Scene, box: UtmBox) => Promise<NdviWindow>;
}

interface BoxesRow {
    hasOutline: boolean;
    west: number | null; south: number | null; east: number | null; north: number | null;
    minX35: number | null; minY35: number | null; maxX35: number | null; maxY35: number | null;
    minX34: number | null; minY34: number | null; maxX34: number | null; maxY34: number | null;
}

interface StoredMonth {
    month: string;
    sceneId: string | null;
    acquiredOn: string | null;
    clearShare: number | null;
    checkedAt: Date;
    meanNdvi: number | null;
}

/** `YYYY-MM-01` for the `NDVI_MONTHS` months ending with `now`'s, oldest first. */
export function monthsEndingAt(now: Date): string[] {
    const out: string[] = [];
    for (let i = NDVI_MONTHS - 1; i >= 0; i--) {
        const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
        out.push(d.toISOString().slice(0, 10));
    }
    return out;
}

const monthEnd = (first: string) => {
    const d = new Date(`${first}T00:00:00Z`);
    return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
};

/**
 * Which months still need work: never stored, the current month (a clearer
 * scene may yet come), or stored empty while recent enough to fill.
 */
export function monthsToFetch(all: string[], stored: StoredMonth[], now: Date): string[] {
    const byMonth = new Map(stored.map((s) => [s.month, s]));
    const current = all[all.length - 1];
    return all.filter((m) => {
        const s = byMonth.get(m);
        if (!s) return true;
        if (m === current) return now.getTime() - new Date(s.checkedAt).getTime() > 24 * 3600 * 1000;
        if (s.sceneId) return false;
        return now.getTime() - new Date(`${monthEnd(m)}T23:59:59Z`).getTime() < RECHECK_EMPTY_DAYS * 24 * 3600 * 1000;
    });
}

export interface NdviSyncResult {
    status: 'synced' | 'no-outline';
    fetched: number;
    empty: number;
}

export async function syncParcelNdviMonths(
    ctx: RequestContext,
    parcelId: string,
    deps: NdviDeps,
    now: Date = new Date(),
): Promise<NdviSyncResult> {
    assertCanWrite(ctx);
    const plan = await runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({ where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null }, select: { id: true } });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');
        const [boxes] = await db.$queryRaw<BoxesRow[]>(parcelImageryBoxesSql(ctx.tenantId, parcelId, BUFFER_M));
        const stored = await db.$queryRaw<StoredMonth[]>(parcelNdviMonthsSql(ctx.tenantId, parcelId));
        return { boxes, stored };
    });
    const b = plan.boxes;
    if (!b?.hasOutline || b.west === null) return { status: 'no-outline', fetched: 0, empty: 0 };
    const wgs = { west: Number(b.west), south: Number(b.south), east: Number(b.east), north: Number(b.north) };
    const utm: Record<number, UtmBox> = {
        32635: { minX: Number(b.minX35), minY: Number(b.minY35), maxX: Number(b.maxX35), maxY: Number(b.maxY35) },
        32634: { minX: Number(b.minX34), minY: Number(b.minY34), maxX: Number(b.maxX34), maxY: Number(b.maxY34) },
    };

    const todo = monthsToFetch(monthsEndingAt(now), plan.stored, now);
    const results: Array<{ month: string; window: NdviWindow | null }> = [];
    for (const month of todo) { // guardrail-allow: n+1 — one search per month, at most 13
        const scenes = (await deps.searchScenes(wgs, month, monthEnd(month)))
            .filter((s) => utm[s.epsg])
            .slice(0, SCENES_PER_MONTH);
        let chosen: { scene: Sentinel2Scene; share: number } | null = null;
        for (const scene of scenes) {
            const share = await deps.clearShareOver(scene, utm[scene.epsg]!);
            if (!chosen || share > chosen.share) chosen = { scene, share };
            if (share >= CLEAR_ENOUGH) break;
        }
        const window = chosen && chosen.share >= CLEAR_AT_LEAST ? await deps.readNdvi(chosen.scene, utm[chosen.scene.epsg]!) : null;
        results.push({ month, window });
    }

    await runInTenantContext(ctx, async (db) => {
        for (const r of results) { // guardrail-allow: n+1 — one upsert per month, at most 13
            await db.$executeRaw(upsertParcelNdviMonthSql({
                id: randomUUID(),
                tenantId: ctx.tenantId,
                parcelId,
                month: r.month,
                sceneId: r.window?.sceneId ?? null,
                acquiredOn: r.window?.acquiredOn ?? null,
                clearShare: r.window ? Math.round(r.window.clearShare * 1000) / 1000 : null,
                rasterHex: r.window ? ndviRasterHex(r.window) : null,
            }));
        }
    }, { timeout: 30_000 });

    const fetched = results.filter((r) => r.window).length;
    logger.info('ndvi_sync.parcel', { component: 'parcel-ndvi-months', parcelId, months: todo.length, fetched });
    return { status: 'synced', fetched, empty: results.length - fetched };
}

export interface ParcelNdviMonths {
    parcelId: string;
    months: Array<{ month: string; acquiredOn: string | null; clearShare: number | null; meanNdvi: number | null }>;
    attribution: string;
}

/** The stored months with the field's mean NDVI — what a chart, and the checks, start from. */
export async function getParcelNdviMonths(ctx: RequestContext, parcelId: string): Promise<ParcelNdviMonths> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({ where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null }, select: { id: true } });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');
        const rows = await db.$queryRaw<StoredMonth[]>(parcelNdviMonthsSql(ctx.tenantId, parcelId));
        return {
            parcelId,
            months: rows.map((r) => ({
                month: r.month,
                acquiredOn: r.acquiredOn,
                clearShare: r.clearShare === null ? null : Number(r.clearShare),
                meanNdvi: r.meanNdvi === null ? null : Math.round(Number(r.meanNdvi) * 1000) / 1000,
            })),
            attribution: SENTINEL2_ATTRIBUTION,
        };
    });
}
