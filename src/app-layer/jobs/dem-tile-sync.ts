/**
 * dem-tile-sync — fetch the elevation tiles new fields need (#3549).
 *
 * The slope read (#3539) measures from Copernicus GLO-30 tiles held in our own
 * database, and until this job those tiles arrived only when somebody ran
 * `dist/seed.mjs dem-tiles` by hand. A field drawn outside every held tile
 * therefore read "slope unknown" indefinitely — honest, and silent. Daily, the
 * same idempotent `syncDemTiles` the seed calls: it fetches only tiles that are
 * needed and not yet held, so a quiet day costs one query over parcel boxes and
 * no network at all.
 *
 * Tenantless. `DemTile` / `DemRaster` are a global catalogue of terrain, one
 * fact for every farm; the job READS every live parcel's box (that is what
 * "needed" means) but writes nothing tenant-scoped, and a payload tenantId
 * would name one farm for work done for all of them.
 *
 * Reads through the privileged client it is handed, as `exchange-expiry-sweep`
 * does: the population is every farm's outlines, which no tenant context can
 * see in one query.
 */
import type { PrismaClient } from '@prisma/client';
import { logger } from '@/lib/observability/logger';
import { syncDemTiles } from '@/lib/terrain/dem-tiles';

/** A tile is 3–40 MB; a stalled download must not hold a worker slot for ever. */
export const DEM_FETCH_TIMEOUT_MS = 180_000;

export interface DemTileSyncReading {
    /** Tiles under some live parcel. */
    needed: number;
    alreadyHeld: number;
    loaded: string[];
    /** Asked for and answered "no such tile" — open sea. Recorded so it is not asked again. */
    absent: string[];
}

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ status: number; ok: boolean; arrayBuffer(): Promise<ArrayBuffer> }>;

export async function runDemTileSync(db: PrismaClient, fetchImpl: FetchLike = fetch): Promise<DemTileSyncReading> {
    const result = await syncDemTiles(db, async (url) => {
        const res = await fetchImpl(url, { signal: AbortSignal.timeout(DEM_FETCH_TIMEOUT_MS) });
        return { status: res.status, bytes: res.ok ? Buffer.from(await res.arrayBuffer()) : null };
    });
    const reading: DemTileSyncReading = {
        needed: result.needed,
        alreadyHeld: result.alreadyLoaded,
        loaded: result.loaded,
        absent: result.absent,
    };
    // A structured reading, never a `[tag]` console line — those are collected
    // out of a jest run only, and a job's would reach nobody.
    logger.info('dem_tile_sync.reading', { component: 'dem-tile-sync', ...reading });
    return reading;
}
