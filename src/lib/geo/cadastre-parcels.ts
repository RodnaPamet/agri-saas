/**
 * Cadastre VECTOR parcels — the EXTENT rules. Pure, no I/O, no env.
 *
 * What the overlay will answer about: a bbox that parses, falls over Bulgaria,
 * and is no wider than one viewport. The route applies all three before any
 * read, and this module is deliberately the only place they are stated.
 *
 * It used to build an ArcGIS `/query` URL and trim the upstream's properties
 * too — the free АГКК layer behind `CADASTRE_PARCELS_URL` (spp.api.bg
 * CadBaseMap MapServer/2). **That upstream and every helper for it are gone
 * (#3325):** it answers 403 Forbidden to every query from production, and the
 * overlay reads the КАИС OpenData index instead
 * (`app-layer/usecases/cadastre-overlay.ts`), which is where the features and
 * their properties now come from. The Redis cache key went with it — an
 * indexed read of our own Postgres does not need one, and a cached answer
 * would outlive the indexing it was waiting for.
 *
 * The three extent rules survived the change of source because they are about
 * the ASK, not the answer: a bbox outside Bulgaria is a bug or a probe
 * whatever is behind the route, and a region-wide span is a request nobody's
 * map makes.
 */

/** lon/lat bbox `[west, south, east, north]` (EPSG:4326, degrees). */
export type Bbox = [number, number, number, number];

/**
 * Bulgaria's lon/lat envelope for the VECTOR parcels overlay. Slightly wider
 * than the raster envelope in `cadastre-tiles.ts` (lon 22–29, lat 41–44.5) so a
 * boundary field near the border is never clipped. A bbox that does NOT
 * intersect this box is refused (empty FeatureCollection) before any upstream
 * fetch — the cadastre only covers Bulgaria, so a request outside it is either a
 * bug or an abuse probe.
 */
export const CADASTRE_PARCELS_ENVELOPE = {
    west: 22.0,
    south: 41.0,
    east: 29.0,
    north: 44.5,
} as const;

/**
 * Maximum bbox span (degrees) the parcels proxy will serve, per axis. Parcels
 * are only useful zoomed in (the client gates fetches at zoom ~15, where a
 * viewport is well under this). A larger span means a low-zoom request would
 * try to pull much of the country's 1.2M parcels — the cap refuses those
 * (empty FeatureCollection) so a single request can never fan across a region.
 * 0.2° ≈ 15–22 km depending on latitude — comfortably above one phone viewport
 * at zoom 15, comfortably below a regional view.
 */
export const MAX_PARCELS_BBOX_SPAN_DEG = 0.2;

/**
 * Parse a `bbox=west,south,east,north` query value into a validated `Bbox`.
 * Returns `null` when the value is missing, not four numbers, non-finite, or
 * degenerate (west ≥ east or south ≥ north) — the route answers those with a
 * 400 (a malformed request, distinct from a well-formed but out-of-bounds one).
 */
export function parseBbox(raw: string | null): Bbox | null {
    if (!raw) return null;
    const parts = raw.split(',').map((s) => Number(s.trim()));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) return null;
    const [west, south, east, north] = parts;
    if (west >= east || south >= north) return null;
    return [west, south, east, north];
}

/**
 * True when the bbox intersects Bulgaria's envelope (standard AABB overlap).
 * A bbox fully north/south/east/west of the envelope is out.
 */
export function isBboxInBulgaria([west, south, east, north]: Bbox): boolean {
    return !(
        east < CADASTRE_PARCELS_ENVELOPE.west ||
        west > CADASTRE_PARCELS_ENVELOPE.east ||
        north < CADASTRE_PARCELS_ENVELOPE.south ||
        south > CADASTRE_PARCELS_ENVELOPE.north
    );
}

/** True when BOTH bbox spans are within the per-axis cap (bounds abuse). */
export function isBboxWithinSpanCap([west, south, east, north]: Bbox): boolean {
    return east - west <= MAX_PARCELS_BBOX_SPAN_DEG && north - south <= MAX_PARCELS_BBOX_SPAN_DEG;
}
