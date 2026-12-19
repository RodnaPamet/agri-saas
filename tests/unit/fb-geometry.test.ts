/**
 * The ФБ select mode's geometry (#3630): a search result's middle and box,
 * and the ФБ under it — a hole is outside.
 */
import type { Polygon } from 'geojson';
import { bboxOf, contains, middleOf } from '@/components/agro/fb-geometry';

const square = (x: number, y: number, d: number): number[][] => [[x, y], [x + d, y], [x + d, y + d], [x, y + d], [x, y]];
const withHole: Polygon = { type: 'Polygon', coordinates: [square(24.4, 43.2, 0.01), square(24.4025, 43.2025, 0.005)] };

describe('fb-geometry', () => {
    it('finds the box and the middle', () => {
        expect(bboxOf(withHole)).toEqual([24.4, 43.2, 24.41, 43.21]);
        const [x, y] = middleOf({ type: 'Polygon', coordinates: [square(24.4, 43.2, 0.01)] });
        expect(x).toBeCloseTo(24.405, 6);
        expect(y).toBeCloseTo(43.205, 6);
    });

    it('a point is in the ФБ, in its hole is out, outside is out', () => {
        expect(contains(withHole, [24.401, 43.201])).toBe(true);
        expect(contains(withHole, [24.405, 43.205])).toBe(false);
        expect(contains(withHole, [24.5, 43.2])).toBe(false);
        expect(contains({ type: 'MultiPolygon', coordinates: [[square(24.4, 43.2, 0.01)], [square(24.5, 43.2, 0.01)]] }, [24.505, 43.205])).toBe(true);
    });
});
