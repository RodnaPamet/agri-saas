/**
 * A block's satellite map layers from our own Sentinel-2 pipeline (#3595;
 * owner 2026-12-18; Earth Engine is the fallback when it fails, owner
 * 2026-12-19 — `imagery-fallback.ts`).
 *
 * Two steps, as Earth Engine's were: the layer route builds the block's
 * composite for the index and the 30 days ending on the day asked for, and
 * answers a SIGNED tile URL (`tile-token.ts`); the tile route renders one
 * 256² PNG from that composite. The composite is cached for as long as the
 * token lives, so a map's dozens of tiles cost one imagery read.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { locationFootprintsSql } from '@/lib/db/geo';
import { getCacheRedis } from '@/lib/redis';
import { getPermissionsForRole } from '@/lib/permissions';
import { footprintsFromRows, type FootprintRow } from '@/lib/imagery/parcel-indices';
import { buildIndexComposite, parseComposite, serialiseComposite, type CompositeDeps, type IndexComposite } from '@/lib/imagery/index-composite';
import { renderIndexTile } from '@/lib/imagery/index-tiles';
import { signTileToken, TILE_TOKEN_TTL_SECONDS, type TileClaims } from '@/lib/imagery/tile-token';
import type { VegetationIndex } from '@/lib/agro/vegetation-indices';
import { networkImageryDeps } from './parcel-risk';
import { getIndexTileUrl } from '@/lib/agro/earth-engine';
import { fallbackFor, withEarthEngineFallback, type FallbackDeps } from './imagery-fallback';

/**
 * The 30 days ending on the day asked for, as Earth Engine's layer read; and
 * when no pass in them was clear enough — a grey December — the 90, as its
 * adaptive window fell back to older imagery rather than show nothing. The
 * answer's `date` is the newest pass used, so older imagery is labelled so.
 */
const WINDOWS_DAYS = [30, 90] as const;
const ymd = (d: Date) => d.toISOString().slice(0, 10);
const cacheKey = (tenantId: string, locationId: string, index: string, end: string) =>
    `index-composite:v1:${tenantId}:${locationId}:${index}:${end}`;

/** What the layer route answers — the shape Earth Engine's handler answered. */
export interface IndexLayerAnswer {
    configured: true;
    tileUrl: string;
    date?: string;
    error?: 'generation_failed';
}

/**
 * The composite: from the cache, else read and cached. `null` when the block
 * has no outline or no pass in the window was clear enough.
 */
async function compositeFor(
    ctx: RequestContext,
    locationId: string,
    index: VegetationIndex,
    end: string,
    deps: CompositeDeps,
): Promise<IndexComposite | null> {
    const key = cacheKey(ctx.tenantId, locationId, index, end);
    const redis = getCacheRedis();
    if (redis) {
        try {
            const hit = await redis.get(key);
            if (hit === 'none') return null;
            if (hit) return parseComposite(hit);
        } catch {
            /* a cache miss is not an error */
        }
    }
    const fp = await runInTenantContext(ctx, async (db) =>
        footprintsFromRows(await db.$queryRaw<FootprintRow[]>(locationFootprintsSql(ctx.tenantId, locationId))),
    );
    let composite: IndexComposite | null = null;
    for (const days of fp ? WINDOWS_DAYS : []) {
        const from = ymd(new Date(new Date(`${end}T00:00:00Z`).getTime() - days * 86_400_000));
        composite = await buildIndexComposite(index, fp!.footprints, fp!.box, from, end, deps);
        if (composite) break;
    }
    if (redis) {
        try {
            await redis.set(key, composite ? serialiseComposite(composite) : 'none', 'EX', TILE_TOKEN_TTL_SECONDS);
        } catch {
            /* still answered, just uncached */
        }
    }
    return composite;
}

/** The layer route: build (or find) the composite and answer a signed tile URL. */
export async function indexLayer(
    ctx: RequestContext,
    locationId: string,
    index: VegetationIndex,
    opts: { date?: string; origin: string; now?: Date; imagery?: CompositeDeps; fallback?: FallbackDeps },
): Promise<IndexLayerAnswer> {
    assertCanRead(ctx);
    const now = opts.now ?? new Date();
    const end = opts.date ?? ymd(now);
    type Read = { kind: 'own'; composite: IndexComposite | null } | { kind: 'earthengine'; tileUrl: string; date: string | null };
    let read: Read;
    try {
        read = (
            await withEarthEngineFallback<Read>(
                `map-layer:${index}`,
                async () => ({ kind: 'own', composite: await compositeFor(ctx, locationId, index, end, opts.imagery ?? networkImageryDeps) }),
                // The fallback (owner 2026-12-19): Earth Engine's own tiles,
                // clipped to the fields, as the layer was drawn before #3595.
                async () => {
                    const fp = await runInTenantContext(ctx, async (db) =>
                        footprintsFromRows(await db.$queryRaw<FootprintRow[]>(locationFootprintsSql(ctx.tenantId, locationId))),
                    );
                    if (!fp) return { kind: 'own', composite: null };
                    const start = ymd(new Date(new Date(`${end}T00:00:00Z`).getTime() - WINDOWS_DAYS[0] * 86_400_000));
                    const dayAfter = ymd(new Date(new Date(`${end}T00:00:00Z`).getTime() + 86_400_000));
                    const ee = await getIndexTileUrl(index, fp.box, { start, end: dayAfter }, fp.outline ?? undefined);
                    return { kind: 'earthengine', tileUrl: ee.tileUrl, date: ee.acquiredDate };
                },
                opts.fallback ?? fallbackFor(ctx),
            )
        ).value;
    } catch {
        // Both sources failed: the map must not break, the overlay stays off.
        return { configured: true, tileUrl: '', date: end, error: 'generation_failed' };
    }
    if (read.kind === 'earthengine') return { configured: true, tileUrl: read.tileUrl, date: read.date ?? end };
    const composite = read.composite;
    if (!composite) return { configured: true, tileUrl: '' };
    const token = signTileToken({ t: ctx.tenantId, l: locationId, i: index, d: end, e: Math.floor(now.getTime() / 1000) + TILE_TOKEN_TTL_SECONDS });
    return {
        configured: true,
        tileUrl: `${opts.origin}/api/public/index-tiles/${token}/{z}/{x}/{y}`,
        date: composite.acquiredDate ?? end,
    };
}

/**
 * The tile route, once it has verified the token (`verifyTileToken`): the
 * claims say which farm, block, index and day, and that a person who could
 * see them asked within the last six hours. `null` for a tile with nothing
 * on it.
 */
export async function indexTile(
    claims: TileClaims,
    z: number,
    x: number,
    y: number,
    opts: { imagery?: CompositeDeps } = {},
): Promise<Buffer | null> {
    // The token is the authority, as Earth Engine's mapid was; a read under
    // the farm's own tenant context, as a job reads (`snapshot.ts`).
    const ctx: RequestContext = {
        requestId: `index-tile-${claims.t}`,
        userId: 'system',
        tenantId: claims.t,
        role: 'READER',
        permissions: { canRead: true, canWrite: false, canAdmin: false, canAudit: false, canExport: false },
        appPermissions: getPermissionsForRole('READER'),
    };
    const composite = await compositeFor(ctx, claims.l, claims.i, claims.d, opts.imagery ?? networkImageryDeps);
    return composite ? renderIndexTile(composite, z, x, y) : null;
}
