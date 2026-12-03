/**
 * Unit test — the reprojecting geometry SQL fragment (src/lib/db/geo.ts).
 *
 * Asserts the STRUCTURE of `reprojectedGeometrySql`, not a live DB result:
 * the reprojection (`ST_Transform → 4326`) must be applied BEFORE the repair
 * (`ST_MakeValid`), the source SRID must be stamped by `ST_SetSRID` inside the
 * transform, and the GeoJSON must ride as a bound parameter while the SRID is
 * inlined as an integer literal. This locks the ordering the cadastre ingest
 * relies on (reproject first, then repair — see the geo.ts docstring).
 */
import {
    reprojectedGeometrySql,
    reprojectedRepairedGeometrySql,
    repairedGeometrySql,
    probeCandidateSridSql,
    wgs84GeoJsonBatchSql,
} from '@/lib/db/geo';
import type { Polygon } from 'geojson';

const POLY: Polygon = {
    type: 'Polygon',
    coordinates: [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]],
};

describe('reprojectedGeometrySql', () => {
    it('emits ST_Transform to 4326 nested inside ST_MakeValid (reproject before repair)', () => {
        const frag = reprojectedGeometrySql(POLY, 7801);
        const text = frag.strings.join('');

        // All the expected PostGIS calls are present.
        for (const fn of ['ST_Multi', 'ST_CollectionExtract', 'ST_MakeValid', 'ST_Transform', 'ST_SetSRID', 'ST_GeomFromGeoJSON']) {
            expect(text).toContain(fn);
        }

        // Nesting order (outer → inner): MakeValid wraps Transform wraps SetSRID.
        // Reproject-before-repair means Transform is INSIDE MakeValid.
        expect(text.indexOf('ST_MakeValid')).toBeLessThan(text.indexOf('ST_Transform'));
        expect(text.indexOf('ST_Transform')).toBeLessThan(text.indexOf('ST_SetSRID'));

        // Target SRID 4326 and the inlined source SRID literal both present.
        expect(text).toContain('4326');
        expect(text).toContain('7801');
    });

    it('binds the GeoJSON as a parameter and inlines the SRID (not a bind value)', () => {
        const frag = reprojectedGeometrySql(POLY, 32635);
        // The GeoJSON string is the sole bound value; the SRID is raw SQL text.
        expect(frag.values).toHaveLength(1);
        expect(String(frag.values[0])).toContain('"type":"Polygon"');
        expect(frag.values.some((v) => v === 32635 || v === '32635')).toBe(false);
        expect(frag.strings.join('')).toContain('32635');
    });

    it('rejects a non-integer / non-positive source SRID', () => {
        expect(() => reprojectedGeometrySql(POLY, 0)).toThrow();
        expect(() => reprojectedGeometrySql(POLY, 4326.5)).toThrow();
    });
});

describe('reprojectedRepairedGeometrySql (Part A alias)', () => {
    it('is byte-identical in structure to reprojectedGeometrySql', () => {
        const a = reprojectedRepairedGeometrySql(POLY, 7801).strings.join('');
        const b = reprojectedGeometrySql(POLY, 7801).strings.join('');
        expect(a).toBe(b);
    });
});

describe('probeCandidateSridSql (Part A candidate-SRID probe)', () => {
    it('transforms each candidate SRID to 4326 and returns bounds columns', () => {
        const frag = probeCandidateSridSql([POLY], [7801, 32635]);
        const text = frag.strings.join('');
        for (const fn of ['ST_Extent', 'ST_Transform', 'ST_SetSRID', 'ST_GeomFromGeoJSON', 'ST_XMin', 'ST_YMax']) {
            expect(text).toContain(fn);
        }
        // Both candidate SRIDs are inlined as integer literals + target 4326.
        expect(text).toContain('7801');
        expect(text).toContain('32635');
        expect(text).toContain('4326');
        // The geometry rides as the sole bound value; SRIDs are raw SQL.
        expect(frag.values).toHaveLength(1);
        expect(frag.values.some((v) => v === 7801 || v === 32635)).toBe(false);
    });

    it('rejects a non-integer / non-positive candidate SRID', () => {
        expect(() => probeCandidateSridSql([POLY], [0])).toThrow();
        expect(() => probeCandidateSridSql([POLY], [7801, 4326.5])).toThrow();
    });
});

describe('wgs84GeoJsonBatchSql (#3307 — the cadastre lookup index)', () => {
    const MULTI = { type: 'MultiPolygon' as const, coordinates: [POLY.coordinates] };

    it('wraps EXACTLY the import\'s reproject-then-repair fragment, once per geometry', () => {
        const frag = wgs84GeoJsonBatchSql([POLY, MULTI], 7801);
        const text = frag.strings.join('');
        const single = reprojectedRepairedGeometrySql(POLY, 7801).strings.join('');
        // The per-geometry fragment appears verbatim inside the batch: the
        // lookup's outline and an imported parcel's come from one pipeline.
        expect(text).toContain(single);
        expect(text.split('ST_Transform').length - 1).toBe(2);
        expect(text).toContain('ST_AsGeoJSON');
        expect(text).toContain('7801');
        // Each geometry is a bound parameter; nothing else is.
        expect(frag.values).toEqual([JSON.stringify(POLY), JSON.stringify(MULTI)]);
    });

    it('repairs without transforming when the source is already WGS84', () => {
        const frag = wgs84GeoJsonBatchSql([POLY]);
        const text = frag.strings.join('');
        expect(text).toContain(repairedGeometrySql(POLY).strings.join(''));
        expect(text).not.toContain('ST_Transform');
    });

    it('rounds to 7 decimals by default — about a centimetre', () => {
        expect(wgs84GeoJsonBatchSql([POLY], 7801).strings.join('')).toMatch(/ST_AsGeoJSON\(.*, 7\)/s);
        expect(wgs84GeoJsonBatchSql([POLY], 7801, 9).strings.join('')).toMatch(/, 9\)/);
    });

    it('refuses an empty batch, a bad digit count and a bad SRID', () => {
        expect(() => wgs84GeoJsonBatchSql([])).toThrow();
        expect(() => wgs84GeoJsonBatchSql([POLY], 7801, 1.5)).toThrow();
        expect(() => wgs84GeoJsonBatchSql([POLY], 7801, 16)).toThrow();
        expect(() => wgs84GeoJsonBatchSql([POLY], 0)).toThrow();
    });
});
