/**
 * The bounding box of an indexed cadastre parcel — pure, no I/O.
 *
 * The viewport overlay (#3325) asks for the parcels that touch the map's
 * current extent. `CadastreLookupParcel.geometry` is a JSONB column, not a
 * PostGIS one, so there is nothing for a spatial predicate to use: the overlay
 * filters on four DERIVED columns instead, written beside the outline when the
 * `cadastre-lookup-index` job indexes a settlement.
 *
 * Four numbers, not a second copy of the outline. That distinction is the
 * reason this is a cache rather than a duplicate source of truth: the geometry
 * stays the only place a shape is stored, and the bbox is recomputed from it on
 * every rebuild of the settlement.
 *
 * A bbox INTERSECT is an over-approximation of a true intersect — it returns a
 * few parcels whose box touches the viewport while their outline does not.
 * That is the right error for a boundary overlay: a parcel drawn slightly
 * outside the window costs nothing, while a missing one leaves a gap in the
 * official boundaries exactly where the operator is looking.
 *
 * @module lib/cadastre/parcel-bbox
 */
import type { Position } from 'geojson';

/** lon/lat bbox `[west, south, east, north]` (EPSG:4326, degrees). */
export type ParcelBbox = [number, number, number, number];

/** The four derived columns, as the index job writes them. */
export interface ParcelBboxColumns {
    minLon: number;
    minLat: number;
    maxLon: number;
    maxLat: number;
}

/**
 * Walk a GeoJSON Polygon / MultiPolygon's positions and return its bbox, or
 * `null` when the geometry yields no usable position at all.
 *
 * `null` is NOT the same as a degenerate box, and the difference matters: a row
 * with no bbox is excluded from the overlay, which is the same row the lookup
 * answers `unavailable` for. A single-point outline would be a real (zero-area)
 * box and is kept — the archive said something, and refusing to draw it would
 * be this module deciding what the cadastre holds.
 *
 * Non-finite coordinates are skipped rather than poisoning the box with NaN:
 * `Math.min(NaN, …)` is NaN for ever, and a NaN column compares false against
 * every viewport, so one bad position would silently remove a whole parcel.
 */
export function bboxOfGeometry(geometry: unknown): ParcelBbox | null {
    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;
    let seen = 0;

    for (const [lon, lat] of positionsOf(geometry)) {
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        seen++;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
    }

    if (seen === 0) return null;
    return [minLon, minLat, maxLon, maxLat];
}

/** `bboxOfGeometry` as the four column values, or `null` on no usable position. */
export function bboxColumnsOfGeometry(geometry: unknown): ParcelBboxColumns | null {
    const bbox = bboxOfGeometry(geometry);
    if (!bbox) return null;
    const [minLon, minLat, maxLon, maxLat] = bbox;
    return { minLon, minLat, maxLon, maxLat };
}

/**
 * Every position in a Polygon or MultiPolygon, whatever the nesting depth.
 *
 * Deliberately structural rather than typed on `Geometry`: the input is a
 * JSONB value read back from Postgres, so `type` may be anything and the
 * coordinates may be any shape. A generator over "arrays of two finite
 * numbers, found at any depth" is both simpler than a per-type walk and
 * correct for a GeometryCollection, which the index does not store today and
 * which would otherwise contribute no positions at all and read as an unusable
 * outline.
 */
function* positionsOf(node: unknown): Generator<Position> {
    if (!Array.isArray(node)) {
        if (node && typeof node === 'object' && 'coordinates' in node) {
            yield* positionsOf((node as { coordinates: unknown }).coordinates);
        }
        if (node && typeof node === 'object' && Array.isArray((node as { geometries?: unknown }).geometries)) {
            for (const g of (node as { geometries: unknown[] }).geometries) yield* positionsOf(g);
        }
        return;
    }
    if (node.length >= 2 && typeof node[0] === 'number' && typeof node[1] === 'number') {
        yield [node[0], node[1]];
        return;
    }
    for (const child of node) yield* positionsOf(child);
}
