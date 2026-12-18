/**
 * A parcel's AB line for a guidance terminal (#3540, the GPS pack): the
 * straight line the tractor drives parallel to, taken along the field's
 * LONGEST STRAIGHT EDGE — what a driver sets by hand on most fields, because
 * passes along the long side mean the fewest turns.
 *
 * "Straight edge", not "longest segment": a boundary traced from orthophoto or
 * the cadastre has its long sides broken into many short segments, so the
 * ring is first simplified (Douglas–Peucker, 2 m — well inside a pass width)
 * and the longest edge of THAT is the line. Its ends are the simplified
 * ring's own vertices, which lie on the real boundary.
 *
 * Distances are on a local equirectangular plane around the ring, which over
 * a field's few hundred metres is exact to centimetres.
 */

export const SIMPLIFY_M = 2;

export interface AbLine {
    a: [number, number];
    b: [number, number];
    lengthM: number;
    /** A → B, clockwise from true north, 0 ≤ h < 360. */
    headingDeg: number;
}

const R = 6_371_008.8;

function project(ring: Array<[number, number]>) {
    const lat0 = ring.reduce((s, p) => s + p[1], 0) / ring.length;
    const kx = (Math.PI / 180) * R * Math.cos((lat0 * Math.PI) / 180);
    const ky = (Math.PI / 180) * R;
    return ring.map(([lon, lat]) => [lon * kx, lat * ky] as [number, number]);
}

function perpDist(p: [number, number], a: [number, number], b: [number, number]): number {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len === 0) return Math.hypot(p[0] - a[0], p[1] - a[1]);
    return Math.abs(dy * p[0] - dx * p[1] + b[0] * a[1] - b[1] * a[0]) / len;
}

/** Indices kept by Douglas–Peucker over an OPEN polyline. */
function simplify(pts: Array<[number, number]>, tol: number): number[] {
    const keep = new Uint8Array(pts.length);
    keep[0] = 1;
    keep[pts.length - 1] = 1;
    const stack: Array<[number, number]> = [[0, pts.length - 1]];
    while (stack.length) {
        const [i, j] = stack.pop()!;
        let worst = -1, at = -1;
        for (let k = i + 1; k < j; k++) {
            const d = perpDist(pts[k]!, pts[i]!, pts[j]!);
            if (d > worst) { worst = d; at = k; }
        }
        if (worst > tol) {
            keep[at] = 1;
            stack.push([i, at], [at, j]);
        }
    }
    return [...keep.keys()].filter((k) => keep[k]);
}

/** The AB line of a closed outer ring of `[lon, lat]`, or null for a degenerate one. */
export function abLineOf(ring: Array<[number, number]>, toleranceM = SIMPLIFY_M): AbLine | null {
    const open = ring.length > 1 && ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1] ? ring.slice(0, -1) : ring;
    if (open.length < 3) return null;
    const xy = project(open);
    // Split the ring at its vertex farthest from the first, so the closed
    // ring becomes two open chains Douglas–Peucker can work on.
    let far = 0, farD = -1;
    for (let k = 1; k < xy.length; k++) {
        const d = Math.hypot(xy[k]![0] - xy[0]![0], xy[k]![1] - xy[0]![1]);
        if (d > farD) { farD = d; far = k; }
    }
    const idx = [...xy.keys(), 0];
    const chainA = idx.slice(0, far + 1);
    const chainB = idx.slice(far);
    const kept = [
        ...simplify(chainA.map((k) => xy[k]!), toleranceM).map((k) => chainA[k]!),
        ...simplify(chainB.map((k) => xy[k]!), toleranceM).slice(1).map((k) => chainB[k]!),
    ];
    let best: [number, number] | null = null, bestLen = 0;
    for (let k = 0; k + 1 < kept.length; k++) {
        const p = xy[kept[k]!]!, q = xy[kept[k + 1]!]!;
        const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
        if (len > bestLen) { bestLen = len; best = [kept[k]!, kept[k + 1]!]; }
    }
    if (!best || bestLen === 0) return null;
    const [i, j] = best;
    const dx = xy[j]![0] - xy[i]![0], dy = xy[j]![1] - xy[i]![1];
    const heading = ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
    return { a: open[i]!, b: open[j]!, lengthM: bestLen, headingDeg: heading };
}
