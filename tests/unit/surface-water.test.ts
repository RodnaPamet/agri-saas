/**
 * What counts as surface water (roadmap step 2, #3521) and the OSM extract
 * reader, without a database.
 */
import JSZip from 'jszip';
import { KKKR_WATER_CODES, OSM_WATER_KINDS, waterKindOf } from '@/lib/regulatory/surface-water';
import { readOsmWaterExtract } from '@/lib/regulatory/osm-water-load';
import { tinyLayer } from '../helpers/tiny-shapefile';

describe('what counts', () => {
    it('the cadastre codes the orders name, and the doubtful ones the owner ruled in', () => {
        for (const code of ['3100', '3110', '3140', '3190', '3200']) expect(KKKR_WATER_CODES[code]).toBeDefined();
        // Owner ruling 2026-12-18: ponds, fish ponds, ravines, facilities, marsh count.
        for (const code of ['3150', '3160', '3930', '3240', '3130']) expect(KKKR_WATER_CODES[code]).toBeDefined();
        // Forest clearings and quarries are not water.
        expect(KKKR_WATER_CODES['3020']).toBeUndefined();
        expect(KKKR_WATER_CODES['3540']).toBeUndefined();
    });

    it('OSM: lines and areas of water count; docks, glaciers and wet meadows do not', () => {
        for (const k of ['stream', 'river', 'canal', 'drain', 'water', 'reservoir', 'riverbank', 'wetland_marsh']) {
            expect(OSM_WATER_KINDS[k]).toBeDefined();
        }
        for (const k of ['dock', 'glacier', 'wetland_wet_meadow']) expect(OSM_WATER_KINDS[k]).toBeUndefined();
    });

    it('one vocabulary across both sources', () => {
        expect(waterKindOf('kkkr', '3190')).toBe('irrigation-canal');
        expect(waterKindOf('osm', 'riverbank')).toBe('river');
        expect(waterKindOf('osm', 'something-new')).toBe('other');
    });
});

async function extract(opts: { withAreas?: boolean; readme?: boolean } = {}) {
    const zip = new JSZip();
    if (opts.readme !== false) zip.file('README', 'This file contains OpenStreetMap data as of 2026-12-16T21:21:18Z. Every day');
    tinyLayer(zip, 'gis_osm_waterways_free_1', 3, [
        { fields: { osm_id: '101', fclass: 'stream', name: 'Черна река' }, parts: [[[24.28, 43.2], [24.29, 43.21]]] },
        { fields: { osm_id: '102', fclass: 'canal', name: '' }, parts: [[[24.3, 43.2], [24.31, 43.2]]] },
    ]);
    if (opts.withAreas !== false) {
        tinyLayer(zip, 'gis_osm_water_a_free_1', 5, [
            { fields: { osm_id: '201', fclass: 'reservoir', name: 'Язовир' }, parts: [[[24.4, 43.2], [24.4, 43.21], [24.41, 43.21], [24.41, 43.2], [24.4, 43.2]]] },
            { fields: { osm_id: '202', fclass: 'dock', name: '' }, parts: [[[24.5, 43.2], [24.5, 43.21], [24.51, 43.21], [24.51, 43.2], [24.5, 43.2]]] },
        ]);
    }
    // A layer the reader must ignore.
    tinyLayer(zip, 'gis_osm_roads_free_1', 3, [{ fields: { osm_id: '9', fclass: 'primary', name: '' }, parts: [[[24, 43], [24.1, 43.1]]] }]);
    return zip.generateAsync({ type: 'nodebuffer' });
}

describe('readOsmWaterExtract', () => {
    it('keeps the counted kinds from both water layers, with UTF-8 names and the extract date', async () => {
        const parsed = await readOsmWaterExtract(await extract());
        expect(parsed.rows.map((r) => [r.osmId, r.kind, r.name]).sort()).toEqual([
            ['101', 'stream', 'Черна река'],
            ['102', 'canal', null],
            ['201', 'reservoir', 'Язовир'],
        ]);
        expect(parsed.skipped).toBe(1); // the dock
        expect(parsed.dataAsOf?.toISOString()).toBe('2026-12-16T21:21:18.000Z');
    });

    it('refuses an extract missing a water layer — half the water is not "no water"', async () => {
        await expect(readOsmWaterExtract(await extract({ withAreas: false }))).rejects.toThrow(/gis_osm_water_a_free_1/);
    });
});
