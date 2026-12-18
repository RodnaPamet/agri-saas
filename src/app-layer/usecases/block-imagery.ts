/**
 * A block's NDVI and NDMI over a window, for the field briefing (#3594;
 * owner 2026-12-18: nothing farmer-facing stays on Earth Engine).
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

export interface BlockIndexMeans {
    ndvi: number | null;
    ndmi: number | null;
    acquiredDate: string | null;
}

export async function readBlockIndexMeans(
    ctx: RequestContext,
    locationId: string,
    from: string,
    to: string,
    imagery: ParcelImageryDeps = networkImageryDeps,
): Promise<BlockIndexMeans> {
    assertCanRead(ctx);
    const fp = await runInTenantContext(ctx, async (db) =>
        footprintsFromRows(await db.$queryRaw<FootprintRow[]>(locationFootprintsSql(ctx.tenantId, locationId))),
    );
    if (!fp) return { ndvi: null, ndmi: null, acquiredDate: null };
    const { means } = await parcelComposite(fp.footprints, fp.box, from, to, imagery);
    return { ndvi: means.ndvi, ndmi: means.ndmi, acquiredDate: means.acquiredDate };
}
