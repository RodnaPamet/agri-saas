/**
 * The DERIVED bbox the overlay filters on (#3325), and the row→feature mapping.
 *
 * These four numbers ARE the overlay's query: the route reads parcels whose box
 * overlaps the map extent, so a box that is too small silently hides official
 * boundaries and one with lat/lon swapped returns parcels from somewhere else.
 * Neither failure is visible on a map — a missing boundary looks like a gap in
 * the cadastre — so the values are asserted rather than their shape.
 */
import { bboxColumnsOfGeometry, bboxOfGeometry } from '@/lib/cadastre/parcel-bbox';
import { overlayFeaturesFromRows } from '@/lib/cadastre/viewport-overlay';

const SQUARE = {
    type: 'Polygon',
    coordinates: [[[23.0, 42.0], [23.0, 42.5], [23.4, 42.5], [23.4, 42.0], [23.0, 42.0]]],
};

describe('bboxOfGeometry', () => {
    it('is the coordinate extrema of a Polygon, in lon/lat order', () => {
        expect(bboxOfGeometry(SQUARE)).toEqual([23.0, 42.0, 23.4, 42.5]);
    });

    it('spans every part of a MultiPolygon, not just the first', () => {
        const multi = {
            type: 'MultiPolygon',
            coordinates: [
                [[[23.0, 42.0], [23.0, 42.1], [23.1, 42.1], [23.0, 42.0]]],
                [[[24.0, 43.0], [24.0, 43.1], [24.1, 43.1], [24.0, 43.0]]],
            ],
        };
        // A box covering only the first part would hide the second parcel half
        // of a split outline — invisible on a map.
        expect(bboxOfGeometry(multi)).toEqual([23.0, 42.0, 24.1, 43.1]);
    });

    it('reaches positions at any nesting depth, including a GeometryCollection', () => {
        // The index does not store one today; a walker blind to it would
        // report a perfectly good outline as unusable.
        const collection = { type: 'GeometryCollection', geometries: [SQUARE] };
        expect(bboxOfGeometry(collection)).toEqual([23.0, 42.0, 23.4, 42.5]);
    });

    it('keeps a zero-area outline rather than calling it unusable', () => {
        // One position is a real (degenerate) box. Refusing to draw it would be
        // this module deciding what the cadastre holds.
        expect(bboxOfGeometry({ type: 'Point', coordinates: [23.1, 42.2] })).toEqual([23.1, 42.2, 23.1, 42.2]);
    });

    it('skips a non-finite coordinate instead of poisoning the whole box', () => {
        const dirty = {
            type: 'Polygon',
            coordinates: [[[23.0, 42.0], [Number.NaN, 42.5], [23.4, 42.5], [23.0, 42.0]]],
        };
        // `Math.min(NaN, …)` is NaN for ever, and a NaN column compares false
        // against every viewport — so one bad position would remove a whole
        // parcel from the overlay with nothing failing.
        expect(bboxOfGeometry(dirty)).toEqual([23.0, 42.0, 23.4, 42.5]);
    });

    it('is null — not a degenerate box — when there is no usable position', () => {
        // Null ⇔ the row is left out of the overlay, which is the same row the
        // lookup answers `unavailable` for.
        expect(bboxOfGeometry(null)).toBeNull();
        expect(bboxOfGeometry({})).toBeNull();
        expect(bboxOfGeometry({ type: 'Polygon', coordinates: [] })).toBeNull();
        expect(bboxOfGeometry({ type: 'Polygon', coordinates: [[['a', 'b']]] })).toBeNull();
        expect(bboxColumnsOfGeometry(null)).toBeNull();
    });

    it('names the columns the way the index job writes them', () => {
        expect(bboxColumnsOfGeometry(SQUARE)).toEqual({ minLon: 23.0, minLat: 42.0, maxLon: 23.4, maxLat: 42.5 });
    });
});

describe('overlayFeaturesFromRows', () => {
    const row = (over: Partial<{ cadastralId: string; ekatte: string; geometry: unknown; nusetype: string | null }> = {}) => ({
        cadastralId: '68134.8360.729',
        ekatte: '68134',
        geometry: SQUARE,
        nusetype: '2500',
        ...over,
    });

    it('carries the stored identifier, settlement and land-use code', () => {
        const { features, unusable } = overlayFeaturesFromRows([row()]);
        expect(unusable).toBe(0);
        expect(features).toEqual([
            {
                type: 'Feature',
                geometry: expect.objectContaining({ type: 'Polygon' }),
                properties: { upi: '68134.8360.729', ekatte: '68134', nusetype: '2500' },
            },
        ]);
    });

    it('COUNTS a row whose stored outline does not validate, rather than dropping it silently', () => {
        const { features, unusable } = overlayFeaturesFromRows([row(), row({ geometry: { type: 'Nonsense' } })]);
        // The archive HAS that parcel, so leaving it out unreported would be
        // the overlay claiming the cadastre is empty there. The usecase turns a
        // non-zero count into `unavailable`.
        expect(features).toHaveLength(1);
        expect(unusable).toBe(1);
    });

    it('answers nothing for no rows, with nothing unusable', () => {
        expect(overlayFeaturesFromRows([])).toEqual({ features: [], unusable: 0 });
    });
});
