/**
 * One slope measurement, both orders' bands (#3521), and the tile names.
 */
import { slopeBands, slopePercent, SLOPE_MIN_PIXELS } from '@/lib/regulatory/slope-bands';
import { demTileKey, demTilesForBox, demTileUrl } from '@/lib/terrain/dem-tiles';

describe('slopeBands', () => {
    it('maps the six classes onto both schemes', () => {
        const b = slopeBands({ 1: 10, 2: 10, 3: 20, 4: 10, 5: 40, 6: 10 });
        expect(b.degrees).toEqual({ under3: 0.2, from3to6: 0.3, from6to12: 0.4, over12: 0.1 });
        expect(b.percent).toEqual({ upTo5: 0.1, from5to10: 0.3, over10: 0.6 });
    });

    it('2.862°–3° is over 5% yet under 3°; 5.711°–6° is over 10% yet under 6°', () => {
        expect(slopeBands({ 2: 1 })).toMatchObject({ percent: { from5to10: 1 }, degrees: { under3: 1 } });
        expect(slopeBands({ 4: 1 })).toMatchObject({ percent: { over10: 1 }, degrees: { from3to6: 1 } });
    });

    it('no pixels is no shares, not a flat field', () => {
        expect(slopeBands({}).percent).toEqual({ upTo5: 0, from5to10: 0, over10: 0 });
    });

    it('degrees to percent', () => {
        expect(slopePercent(5.711)).toBeCloseTo(10, 0);
        expect(slopePercent(2.862)).toBeCloseTo(5, 0);
        expect(SLOPE_MIN_PIXELS).toBeGreaterThan(5);
    });
});

describe('Copernicus tiles', () => {
    it('names a tile by its south-west corner', () => {
        expect(demTileKey(43.2, 24.28)).toBe('N43_E024');
        expect(demTileKey(41.9, 22.01)).toBe('N41_E022');
    });

    it('lists every tile a box touches', () => {
        expect(demTilesForBox(24.9, 42.9, 25.1, 43.1)).toEqual(['N42_E024', 'N42_E025', 'N43_E024', 'N43_E025']);
    });

    it('points at the open-data bucket', () => {
        expect(demTileUrl('N43_E024')).toBe(
            'https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N43_00_E024_00_DEM/Copernicus_DSM_COG_10_N43_00_E024_00_DEM.tif',
        );
        expect(() => demTileUrl('nonsense')).toThrow();
    });
});
