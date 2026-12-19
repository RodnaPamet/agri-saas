/**
 * Small geometry for the ФБ select mode (#3630): a shape's middle and box,
 * and whether a point is inside a ФБ — even-odd over every ring, so a hole is
 * outside. Pure, so it is tested without a map.
 */
import type { MultiPolygon, Polygon, Position } from 'geojson';

type Shape = Polygon | MultiPolygon;

function rings(g: Shape): Position[][] {
    return g.type === 'Polygon' ? g.coordinates : g.coordinates.flat();
}

export function bboxOf(g: Shape): [number, number, number, number] {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const ring of rings(g)) {
        for (const [x, y] of ring) {
            if (x! < w) w = x!;
            if (x! > e) e = x!;
            if (y! < s) s = y!;
            if (y! > n) n = y!;
        }
    }
    return [w, s, e, n];
}

/** The mean of the outer ring's corners: inside any field that is not a crescent. */
export function middleOf(g: Shape): [number, number] {
    const outer = g.type === 'Polygon' ? g.coordinates[0]! : g.coordinates[0]![0]!;
    const pts = outer.slice(0, -1);
    const x = pts.reduce((a, p) => a + p[0]!, 0) / pts.length;
    const y = pts.reduce((a, p) => a + p[1]!, 0) / pts.length;
    return [x, y];
}

export function contains(g: Shape, [px, py]: [number, number]): boolean {
    let inside = false;
    for (const ring of rings(g)) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i] as [number, number];
            const [xj, yj] = ring[j] as [number, number];
            if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
        }
    }
    return inside;
}
