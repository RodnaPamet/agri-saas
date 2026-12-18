/**
 * The polygon shapefile writer (#3540): what it writes reads back through
 * shpjs — the reader the spatial import already uses — with Cyrillic intact,
 * numbers formatted, and a field schema like СЕУ's own export.
 */
import JSZip from 'jszip';
import { loadShpjs } from '@/lib/spatial/parse';
import { WGS84_PRJ, writeLineShapefile, writePolygonShapefile, type DbfField } from '@/lib/spatial/shapefile-writer';

const fields: DbfField[] = [
    { name: 'gid', type: 'N', length: 9 },
    { name: 'name', type: 'C', length: 80 },
    { name: 'virtual_ar', type: 'N', length: 24, decimals: 15 },
    { name: 'mestnost', type: 'C', length: 80 },
];
// Clockwise outer ring (ESRI), a counter-clockwise hole.
const outer: Array<[number, number]> = [[24.3, 43.13], [24.3, 43.14], [24.31, 43.14], [24.31, 43.13], [24.3, 43.13]];
const hole: Array<[number, number]> = [[24.302, 43.132], [24.304, 43.132], [24.304, 43.134], [24.302, 43.134], [24.302, 43.132]];

async function readBack(files: { shp: Buffer; shx: Buffer; dbf: Buffer }) {
    const zip = new JSZip();
    zip.file('parcels.shp', files.shp);
    zip.file('parcels.shx', files.shx);
    zip.file('parcels.dbf', files.dbf);
    zip.file('parcels.prj', WGS84_PRJ);
    zip.file('parcels.cpg', 'UTF-8');
    const shp = await loadShpjs();
    return shp(await zip.generateAsync({ type: 'nodebuffer' }));
}

describe('writePolygonShapefile', () => {
    it('reads back: polygons, Cyrillic text and numbers', async () => {
        const files = writePolygonShapefile(fields, [
            { rings: [outer, hole], attributes: { gid: 1, name: '20688.80', virtual_ar: 348.397, mestnost: 'ЕЛЕДЖИКОВОТО' } },
            { rings: [outer], attributes: { gid: 2, name: '15655-19', virtual_ar: null, mestnost: null } },
        ]);
        const fc = (await readBack(files)) as unknown as { features: Array<{ geometry: { type: string; coordinates: number[][][] }; properties: Record<string, unknown> }> };
        expect(fc.features).toHaveLength(2);
        expect(fc.features[0]!.geometry.type).toBe('Polygon');
        expect(fc.features[0]!.geometry.coordinates).toHaveLength(2);
        expect(fc.features[0]!.properties).toMatchObject({ gid: 1, name: '20688.80', mestnost: 'ЕЛЕДЖИКОВОТО' });
        expect(fc.features[0]!.properties.virtual_ar).toBeCloseTo(348.397, 6);
        expect(fc.features[1]!.properties.name).toBe('15655-19');
    });

    it('the dbf is dBASE III with UTF-8 text, as СЕУ writes it', () => {
        const { dbf } = writePolygonShapefile(fields, [{ rings: [outer], attributes: { gid: 7, name: 'Дерманци', virtual_ar: 1.5, mestnost: '' } }]);
        expect(dbf[0]).toBe(0x03);
        expect(dbf.readUInt32LE(4)).toBe(1);
        expect(dbf.readUInt16LE(8)).toBe(32 + 32 * 4 + 1);
        expect(dbf.includes(Buffer.from('Дерманци', 'utf8'))).toBe(true);
        expect(dbf[dbf.length - 1]).toBe(0x1a);
    });

    it('cuts long Cyrillic text on a character boundary, never mid-letter', () => {
        const short: DbfField[] = [{ name: 'name', type: 'C', length: 5 }];
        const { dbf } = writePolygonShapefile(short, [{ rings: [outer], attributes: { name: 'ДДД' } }]);
        const value = dbf.subarray(32 + 32 + 1 + 1, 32 + 32 + 1 + 1 + 5);
        // 'Д' is two bytes: two letters fit in 5 bytes, the third would split.
        expect(value.toString('utf8').trimEnd()).toBe('ДД');
    });

    it('refuses an open ring and a field name longer than dBASE allows', () => {
        expect(() => writePolygonShapefile(fields, [{ rings: [outer.slice(0, 4)], attributes: {} }])).toThrow(/closed/);
        expect(() => writePolygonShapefile([{ name: 'virtual_area', type: 'N', length: 9 }], [])).toThrow(/1–10/);
    });
});

describe('writeLineShapefile', () => {
    it('reads back as lines, with their attributes', async () => {
        const files = writeLineShapefile(
            [{ name: 'name', type: 'C', length: 80 }, { name: 'length_m', type: 'N', length: 10, decimals: 1 }],
            [{ paths: [[[24.3, 43.13], [24.31, 43.13]]], attributes: { name: 'Нива 1', length_m: 811.2 } }],
        );
        expect(files.shp.readInt32LE(32)).toBe(3);
        const fc = (await readBack(files)) as unknown as { features: Array<{ geometry: { type: string; coordinates: number[][] }; properties: Record<string, unknown> }> };
        expect(fc.features).toHaveLength(1);
        expect(fc.features[0]!.geometry).toMatchObject({ type: 'LineString', coordinates: [[24.3, 43.13], [24.31, 43.13]] });
        expect(fc.features[0]!.properties).toMatchObject({ name: 'Нива 1', length_m: 811.2 });
    });

    it('refuses a path of one point', () => {
        expect(() => writeLineShapefile([], [{ paths: [[[24.3, 43.13]]], attributes: {} }])).toThrow(/2 or more points/);
    });
});
