/**
 * When the imagery under a point of Meta's canopy map was taken (#3575). Each
 * tile has a GeoJSON of patches with an `acq_date`; over the owner's fields
 * they run from 2010 to 2020, so a detected feature carries its own date
 * rather than one for the tile.
 */
import type { Feature, FeatureCollection, MultiPolygon, Polygon, Position } from 'geojson';

function inRing(ring: Position[], lon: number, lat: number): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i] as [number, number];
        const [xj, yj] = ring[j] as [number, number];
        if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

function inPolygon(rings: Position[][], lon: number, lat: number): boolean {
    if (!rings[0] || !inRing(rings[0], lon, lat)) return false;
    return !rings.slice(1).some((hole) => inRing(hole, lon, lat));
}

/** `YYYY-MM-DD` of the patch holding the point, or null outside every patch. */
export function imageryDateAt(meta: FeatureCollection, lon: number, lat: number): string | null {
    for (const f of meta.features as Feature<Polygon | MultiPolygon, { acq_date?: string }>[]) {
        const g = f.geometry;
        if (!g) continue;
        const hit = g.type === 'Polygon'
            ? inPolygon(g.coordinates, lon, lat)
            : g.type === 'MultiPolygon' ? g.coordinates.some((p) => inPolygon(p, lon, lat)) : false;
        const date = f.properties?.acq_date;
        if (hit && typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    }
    return null;
}
