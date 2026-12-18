/**
 * The AB line of a parcel (#3540, GPS pack): along the field's longest
 * STRAIGHT edge, even when that edge was digitised as many short segments.
 */
import { abLineOf } from '@/lib/spatial/ab-line';

type P = [number, number];
const LAT0 = 43.2;
const M_PER_DEG_LAT = 111_195;
const M_PER_DEG_LON = M_PER_DEG_LAT * Math.cos((LAT0 * Math.PI) / 180);
/** Metres east/north of (24.4, 43.2) → lon/lat. */
const at = (e: number, n: number): P => [24.4 + e / M_PER_DEG_LON, LAT0 + n / M_PER_DEG_LAT];
/** A rotated rectangle `w` × `h` m, rotated `deg` anticlockwise, as a closed ring. */
function rect(w: number, h: number, deg = 0): P[] {
    const r = (deg * Math.PI) / 180;
    const pts = [[0, 0], [w, 0], [w, h], [0, h], [0, 0]] as const;
    return pts.map(([x, y]) => at(x * Math.cos(r) - y * Math.sin(r), x * Math.sin(r) + y * Math.cos(r)));
}

describe('abLineOf', () => {
    it('runs along the long side of a 400 × 100 m field, east–west', () => {
        const ab = abLineOf(rect(400, 100))!;
        expect(ab.lengthM).toBeCloseTo(400, 0);
        expect([90, 270]).toContainEqual(Math.round(ab.headingDeg));
    });

    it('follows the field when it is turned 30°', () => {
        const ab = abLineOf(rect(400, 100, 30))!;
        expect(ab.lengthM).toBeCloseTo(400, 0);
        // East rotated 30° anticlockwise points to 60° from north (or back, 240°).
        expect([60, 240]).toContainEqual(Math.round(ab.headingDeg));
    });

    it('finds the long side when it was digitised as many short, slightly wobbly segments', () => {
        // The 400 m south side as 40 segments of 10 m, each vertex off the
        // straight line by up to 0.5 m; the short sides are single segments.
        const south: P[] = Array.from({ length: 41 }, (_, i) => at(i * 10, i % 2 ? 0.5 : 0));
        const ring: P[] = [...south, at(400, 100), at(0, 100), south[0]!];
        const ab = abLineOf(ring)!;
        expect(ab.lengthM).toBeGreaterThan(399);
        expect([90, 270]).toContainEqual(Math.round(ab.headingDeg));
    });

    it('a real bend is kept: the longer of two arms wins', () => {
        // An L-shaped field: arms of 300 m and 200 m.
        const ring: P[] = [at(0, 0), at(300, 0), at(300, 50), at(50, 50), at(50, 200), at(0, 200), at(0, 0)];
        const ab = abLineOf(ring)!;
        expect(ab.lengthM).toBeCloseTo(300, 0);
    });

    it('is null for a degenerate ring', () => {
        expect(abLineOf([at(0, 0), at(10, 0), at(0, 0)])).toBeNull();
    });
});
