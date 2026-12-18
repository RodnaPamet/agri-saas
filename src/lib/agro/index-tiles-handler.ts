/**
 * Shared handler for the satellite-index tile routes
 * (`/api/t/[tenantSlug]/agro/<index>-tiles`).
 *
 * NDVI / NDMI / NDRE / GNDVI / EVI all have the SAME request shape; only the
 * index differs. Each route file stays a thin `GET` that calls
 * `handleIndexTiles(index, req, params)`. Since #3595 the layer is our own
 * Sentinel-2 composite (`app-layer/usecases/index-tiles.ts`), no longer Earth
 * Engine's.
 *
 *   GET /agro/locations/<locationId>/<index>-tiles?date=<YYYY-MM-DD>
 *
 * The location id is a PATH SEGMENT, not a query param. iOS writes the full
 * request URL — query string included — to the unified log from Apple's own
 * networking layer, below anything an app can suppress, so an id in a query
 * is an id in a device-local log for every client built on the route. The
 * native client already calls these. `date` stays in the query because a
 * date is not an identifier.
 *     → { configured: true, tileUrl: string, date?: string, error?: string }
 *
 * `configured` is always true now — the pipeline needs no credentials; the
 * field stays because every client already reads it. `tileUrl:''` ⇒ nothing
 * to show (no field outlines, no clear pass in 90 days, or a transient
 * failure in `error`) — the overlay simply stays off without breaking the map.
 *
 * `date` is the imagery's REAL acquisition date — the newest pass in the
 * composite — not the requested one: a cloudy stretch legitimately makes them
 * differ, and the client shows this value verbatim.
 */
import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getTenantCtx } from '@/app-layer/context';
import { indexLayer } from '@/app-layer/usecases/index-tiles';
import { resolvePublicOrigin } from '@/lib/http/request-origin';
import type { VegetationIndex } from '@/lib/agro/vegetation-indices';
import { jsonResponse } from '@/lib/api-response';

const QuerySchema = z.object({
    // Optional inspection date; defaults to today. The composite window is
    // the 30 days ENDING on this date. `locationId` used to live here and is
    // now a path segment — see the note above.
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

export async function handleIndexTiles(
    index: VegetationIndex,
    req: NextRequest,
    paramsPromise: Promise<{ tenantSlug: string; locationId: string }>,
) {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    const query = QuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams.entries()));
    // Our own Sentinel-2 pipeline since #3595: always configured, and the
    // tile URL is ours, signed for six hours (`tile-token.ts`).
    return jsonResponse(await indexLayer(ctx, params.locationId, index, {
        date: query.date,
        origin: resolvePublicOrigin(req),
    }));
}
