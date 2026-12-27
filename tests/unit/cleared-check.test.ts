/**
 * The 12-month cleared check for landscape features (#3583).
 */
import { checkFeature, type FeatureMonth } from '@/lib/regulatory/cleared-check';

const m = (month: string, featureMedian: number | null, fieldMedian: number | null, pixels = 12, gridPixels = pixels): FeatureMonth =>
    ({ month, pixels, gridPixels, featureMedian, fieldMedian });

describe('checkFeature', () => {
    it('trees stay green after the field is harvested', () => {
        expect(checkFeature([m('2026-06-01', 0.78, 0.72), m('2026-08-01', 0.74, 0.22), m('2026-09-01', 0.7, 0.25)]))
            .toEqual({ check: 'PRESENT', months: 3 });
    });

    it('a patch that goes bare with the field looks cleared', () => {
        expect(checkFeature([m('2026-06-01', 0.7, 0.72), m('2026-08-01', 0.28, 0.22), m('2026-09-01', 0.3, 0.25)]).check)
            .toBe('CLEARED_SUSPECT');
    });

    it('with the field green all summer, a feature that never greens looks cleared', () => {
        expect(checkFeature([m('2026-06-01', 0.35, 0.7), m('2026-07-01', 0.4, 0.75)]).check).toBe('CLEARED_SUSPECT');
        expect(checkFeature([m('2026-06-01', 0.7, 0.7), m('2026-07-01', 0.72, 0.75)]).check).toBe('PRESENT');
    });

    it('a feature of a pixel or two is too small to judge from space', () => {
        expect(checkFeature([m('2026-08-01', 0.2, 0.2, 2)]).check).toBe('TOO_SMALL');
    });

    it('clouds do not make a feature small (#4021)', () => {
        // Sixteen pixels on the grid, two of them clear in the best month.
        const cloudy = [m('2026-06-01', 0.7, 0.7, 2, 16), m('2026-08-01', null, 0.2, 0, 16)];
        expect(checkFeature(cloudy)).toEqual({ check: 'NO_DATA', months: 0 });
        // One clear month is judged, the cloudy one is not counted.
        expect(checkFeature([...cloudy, m('2026-09-01', 0.7, 0.25, 16)])).toEqual({ check: 'PRESENT', months: 1 });
    });

    it('no clear summer month is no data — never "present"', () => {
        expect(checkFeature([])).toEqual({ check: 'NO_DATA', months: 0 });
        expect(checkFeature([m('2026-08-01', null, 0.3)]).check).toBe('NO_DATA');
    });
});
