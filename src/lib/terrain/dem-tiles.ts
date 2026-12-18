/**
 * The Copernicus GLO-30 elevation tiles behind per-parcel slope (roadmap
 * step 3, #3521; owner 2026-12-18: our own database, Earth Engine stays
 * research-only).
 *
 * GLO-30 is free for any use, commercial included, with attribution. Tiles are
 * 1°×1° Cloud-Optimised GeoTIFFs (~43 MB) in AWS's open-data bucket, named by
 * their south-west corner. Only the tiles under farms' fields are loaded.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { enableGeoTiffForTransactionSql, insertDemTileSql, liveParcelBoxesSql } from '@/lib/db/geo';

export const DEM_ATTRIBUTION =
    '© DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018, provided under COPERNICUS by the European Union and ESA';

const BUCKET = 'https://copernicus-dem-30m.s3.amazonaws.com';

const pad = (n: number, width: number) => String(Math.abs(n)).padStart(width, '0');

/** `N43_E024` for the tile whose south-west corner is (43°N, 24°E). */
export function demTileKey(lat: number, lon: number): string {
    const la = Math.floor(lat);
    const lo = Math.floor(lon);
    return `${la >= 0 ? 'N' : 'S'}${pad(la, 2)}_${lo >= 0 ? 'E' : 'W'}${pad(lo, 3)}`;
}

/** Every tile a box touches. */
export function demTilesForBox(west: number, south: number, east: number, north: number): string[] {
    const keys: string[] = [];
    for (let la = Math.floor(south); la <= Math.floor(north); la++) {
        for (let lo = Math.floor(west); lo <= Math.floor(east); lo++) keys.push(demTileKey(la, lo));
    }
    return keys;
}

/** The tile's address in the open-data bucket. */
export function demTileUrl(key: string): string {
    const m = /^([NS])(\d{2})_([EW])(\d{3})$/.exec(key);
    if (!m) throw new Error(`dem: not a tile key: ${key}`);
    const name = `Copernicus_DSM_COG_10_${m[1]}${m[2]}_00_${m[3]}${m[4]}_00_DEM`;
    return `${BUCKET}/${name}/${name}.tif`;
}

/**
 * Write one tile, replacing any earlier load of it. The GeoTIFF driver is
 * enabled for this one transaction only (see `enableGeoTiffForTransactionSql`).
 */
export async function loadDemTile(db: PrismaClient, key: string, tiff: Buffer): Promise<{ pieces: number }> {
    const fileSha256 = createHash('sha256').update(tiff).digest('hex');
    await db.demTile.deleteMany({ where: { tileKey: key } });
    const tile = await db.demTile.create({ data: { tileKey: key, sourceUrl: demTileUrl(key), fileSha256 } });
    await db.$transaction(
        async (tx) => {
            await tx.$executeRaw(enableGeoTiffForTransactionSql());
            await tx.$executeRaw(insertDemTileSql(tile.id, tiff));
        },
        { timeout: 120_000 },
    );
    const pieces = await db.demRaster.count({ where: { tileId: tile.id } });
    await db.demTile.update({ where: { id: tile.id }, data: { pieces } });
    return { pieces };
}

/** The tiles every live parcel with an outline needs — across all farms. */
export async function demTilesNeeded(db: PrismaClient): Promise<string[]> {
    const rows = await db.$queryRaw<Array<{ west: number; south: number; east: number; north: number }>>(
        liveParcelBoxesSql(),
    );
    const keys = new Set<string>();
    for (const r of rows) for (const k of demTilesForBox(r.west, r.south, r.east, r.north)) keys.add(k);
    return [...keys].sort();
}

export interface DemSyncResult {
    needed: number;
    loaded: string[];
    absent: string[];
    alreadyLoaded: number;
}

/**
 * Fetch and load every needed tile not yet held. A 404 is open sea (no tile
 * exists) and is recorded as `absent` so it is not asked for again.
 */
export async function syncDemTiles(
    db: PrismaClient,
    fetchTile: (url: string) => Promise<{ status: number; bytes: Buffer | null }>,
    onTile?: (key: string, outcome: string) => void,
): Promise<DemSyncResult> {
    const needed = await demTilesNeeded(db);
    const held = new Set((await db.demTile.findMany({ select: { tileKey: true } })).map((t) => t.tileKey));
    const result: DemSyncResult = { needed: needed.length, loaded: [], absent: [], alreadyLoaded: 0 };
    for (const key of needed) {
        if (held.has(key)) {
            result.alreadyLoaded++;
            continue;
        }
        const res = await fetchTile(demTileUrl(key));
        if (res.status === 404 || res.status === 403) {
            await db.demTile.create({ data: { tileKey: key, sourceUrl: demTileUrl(key), absent: true } });
            result.absent.push(key);
            onTile?.(key, 'absent');
            continue;
        }
        if (res.status !== 200 || !res.bytes) throw new Error(`dem: ${key} answered ${res.status}`);
        const { pieces } = await loadDemTile(db, key, res.bytes);
        result.loaded.push(key);
        onTile?.(key, `${pieces} pieces`);
    }
    return result;
}
