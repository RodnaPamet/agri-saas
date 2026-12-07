/**
 * GET /api/t/[tenantSlug]/cadastre/parcels?bbox=west,south,east,north
 *
 * The official Bulgarian cadastre (КККР) parcel boundaries for a map extent,
 * read from the КАИС OpenData index — the same index the lookup by identifier
 * (#3307) reads. MapLibre draws them as a thin boundary line layer UNDER the
 * tenant's own fields.
 *
 * ## It used to proxy АГКК, and answered an empty map for an unknown period
 *
 * The route fetched the ArcGIS layer behind `CADASTRE_PARCELS_URL`
 * (spp.api.bg CadBaseMap MapServer/2) and turned EVERY upstream failure into an
 * empty `200` FeatureCollection, "so the map degrades cleanly". That layer
 * answers **403 Forbidden** to every query from production — measured
 * 2026-12-03 and again 2026-12-06, an nginx HTML page — so the overlay was
 * silently empty, `…/parcels/config` still said `configured: true`, and when it
 * started is unknown (#3325). Nobody reported it, because an empty map is what
 * an area with nothing in it looks like.
 *
 * Two things changed. The source is КАИС OpenData, which answers from
 * production. And a refusal is now VISIBLE: the response is still a GeoJSON
 * FeatureCollection, with a `cadastre` foreign member (RFC 7946 §6.1) saying
 * which of «drawn», «no coverage here», «still indexing» and «could not be
 * answered» a short `features` array means. Degrading to an empty collection is
 * what hid a dead dependency for weeks; a client that ignores the member is no
 * worse off than before.
 *
 * Bounds — unchanged, and all three still answer 200:
 *   - `bbox` must parse to four finite, well-ordered numbers, else 400.
 *   - It must intersect Bulgaria's envelope (lon 22–29, lat 41–44.5).
 *   - Each span is capped at `MAX_PARCELS_BBOX_SPAN_DEG` (0.2° ≈ 15–22 km), so
 *     a low-zoom request cannot ask for a whole region.
 * An extent refused by either of the last two reports `noCoverage`: nothing is
 * drawn, and the client is told why rather than being told the map is empty.
 *
 * Not cached. The ArcGIS proxy cached a day in Redis and a day in the browser
 * because every request was an outbound call to a third party; this is an
 * indexed read of our own Postgres, and a cached `pending` answer would keep
 * showing an empty overlay for a day after the settlement finished indexing.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { isBboxInBulgaria, isBboxWithinSpanCap, parseBbox } from '@/lib/geo/cadastre-parcels';
import { cadastreParcelsInViewport } from '@/app-layer/usecases/cadastre-overlay';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import type { CadastreOverlayResponse, CadastreOverlayStatus } from '@/lib/dto/cadastre-overlay.dto';

/**
 * An answer with no parcels. `status` carries WHY — the whole point of the
 * route's shape — so there is deliberately no zero-argument "empty" helper to
 * reach for by mistake.
 */
function collectionOf(features: CadastreOverlayResponse['features'], status: CadastreOverlayStatus) {
    const body: CadastreOverlayResponse = { type: 'FeatureCollection', features, cadastre: status };
    const headers: Record<string, string> = {
        // An indexed read of our own data, and a `pending` answer must not
        // outlive the indexing it is waiting for.
        'Cache-Control': 'no-store',
    };
    if (status.retryAfterSeconds !== null) headers['Retry-After'] = String(status.retryAfterSeconds);
    return jsonResponse(body, { headers });
}

/** The extent itself is out of scope: nothing to draw, and the client is told so. */
const OUT_OF_BOUNDS: CadastreOverlayStatus = {
    configured: true,
    noCoverage: true,
    pending: false,
    unavailable: false,
    capped: false,
    settlementsOmitted: 0,
    retryAfterSeconds: null,
};

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        // Auth + tenant-access gate before any read — and the overlay's
        // settlements are resolved from THIS tenant's parcels, so the context
        // is also what scopes the answer.
        const ctx = await getTenantCtx(params, req);

        // Malformed bbox → 400 (a bad request, distinct from a well-formed but
        // out-of-scope one).
        const bbox = parseBbox(req.nextUrl.searchParams.get('bbox'));
        if (!bbox) {
            // Coded, not a bare string: the spec declares this operation's 400
            // as `ErrorResponse` and the string contradicted it (#1447). The
            // Bulgarian comes from `errors.INVALID_BBOX` in the catalogue.
            throw codedBadRequest(
                'INVALID_BBOX',
                'The map bounds are not valid. Pan or zoom the map and try again.',
            );
        }

        // Outside Bulgaria, or a span wider than one viewport. Reported as no
        // coverage rather than as an empty extent: the cadastre genuinely has
        // nothing to say about Romania, and a region-sized ask is refused
        // rather than answered.
        if (!isBboxInBulgaria(bbox) || !isBboxWithinSpanCap(bbox)) {
            return collectionOf([], OUT_OF_BOUNDS);
        }

        const outcome = await cadastreParcelsInViewport(ctx, bbox);
        const { features, ...status } = outcome;
        return collectionOf(features, status);
    },
);
