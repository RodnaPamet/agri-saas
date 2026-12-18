/**
 * A block's NDVI and NDMI over a window, for the field briefing (#3594;
 * owner 2026-12-18; Earth Engine is the fallback when it fails, owner
 * 2026-12-19 — `imagery-fallback.ts`).
 *
 * One composite over the union of the block's parcels, from our own
 * Sentinel-2 pipeline — the same readers and rules «Риск» uses
 * (`parcel-indices.ts`): cloud judged over the fields, a per-pixel median,
 * the newest kept pass as the date. The transaction closes before any
 * imagery is read.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { locationFootprintsSql } from '@/lib/db/geo';
import { footprintsFromRows, parcelComposite, type FootprintRow, type ParcelImageryDeps } from '@/lib/imagery/parcel-indices';
import { networkImageryDeps } from './parcel-risk';
import { getIndexMeansForPolygon } from '@/lib/agro/earth-engine';
import { fallbackFor, withEarthEngineFallback, type FallbackDeps, type ImagerySource } from './imagery-fallback';

export interface BlockIndexMeans {
    ndvi: number | null;
    ndmi: number | null;
    acquiredDate: string | null;
    /** Our pipeline, or Earth Engine when it failed (the fallback). Null with no reading. */
    source: ImagerySource | null;
}

export async function readBlockIndexMeans(
    ctx: RequestContext,
    locationId: string,
    from: string,
    to: string,
    imagery: ParcelImageryDeps = networkImageryDeps,
    fallback?: FallbackDeps,
): Promise<BlockIndexMeans> {
    assertCanRead(ctx);
    const fp = await runInTenantContext(ctx, async (db) =>
        footprintsFromRows(await db.$queryRaw<FootprintRow[]>(locationFootprintsSql(ctx.tenantId, locationId))),
    );
    if (!fp) return { ndvi: null, ndmi: null, acquiredDate: null, source: null };
    const end = new Date(new Date(`${to}T00:00:00Z`).getTime() + 86_400_000).toISOString().slice(0, 10);
    const read = await withEarthEngineFallback(
        'briefing',
        async () => (await parcelComposite(fp.footprints, fp.box, from, to, imagery)).means,
        // Earth Engine's window ends exclusively, ours inclusively.
        () => getIndexMeansForPolygon(fp.outline, { start: from, end }),
        fallback ?? fallbackFor(ctx),
    );
    const m = read.value;
    return { ndvi: m.ndvi, ndmi: m.ndmi, acquiredDate: m.acquiredDate, source: m.ndvi != null || m.ndmi != null ? read.source : null };
}
