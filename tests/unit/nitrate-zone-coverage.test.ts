/**
 * The four answers and the sliver tolerance (#3525), without a database.
 */
import {
    SLIVER_MAX_M2,
    SLIVER_MAX_SHARE,
    classifyCoverage,
    designationExpired,
} from '@/lib/regulatory/nitrate-zone-coverage';
import { readNitrateZoneShapefile } from '@/lib/regulatory/nitrate-zone-load';
import { squareRing, tinyShapefileZip } from '../helpers/tiny-shapefile';

const HA = 10_000;

describe('classifyCoverage', () => {
    it('all inside, all outside', () => {
        expect(classifyCoverage({ parcelM2: 5 * HA, insideM2: 5 * HA })).toMatchObject({ status: 'inside', insideShare: 1 });
        expect(classifyCoverage({ parcelM2: 5 * HA, insideM2: 0 })).toMatchObject({ status: 'outside', insideShare: 0 });
    });

    it('a real split is partial', () => {
        expect(classifyCoverage({ parcelM2: 5 * HA, insideM2: 2 * HA })).toMatchObject({
            status: 'partial',
            nearBoundary: false,
            insideShare: 0.4,
        });
    });

    it('a sliver over the line keeps its side and says it is near the boundary', () => {
        expect(classifyCoverage({ parcelM2: 5 * HA, insideM2: 40 })).toMatchObject({ status: 'outside', nearBoundary: true });
        expect(classifyCoverage({ parcelM2: 5 * HA, insideM2: 5 * HA - 40 })).toMatchObject({ status: 'inside', nearBoundary: true });
    });

    it('a sliver needs BOTH limits — a big field cannot hide a corner, a small one cannot hide half', () => {
        // 3 dekares in a 400 ha field: under 1%, over 100 m².
        expect(classifyCoverage({ parcelM2: 400 * HA, insideM2: 3_000 })).toMatchObject({ status: 'partial' });
        // 80 m² of a 120 m² garden: under 100 m², over 1%.
        expect(classifyCoverage({ parcelM2: 120, insideM2: 80 })).toMatchObject({ status: 'partial' });
        expect(SLIVER_MAX_M2).toBe(100);
        expect(SLIVER_MAX_SHARE).toBe(0.01);
    });

    it('an outline with no area is unknown, never outside', () => {
        expect(classifyCoverage({ parcelM2: 0, insideM2: 0 })).toMatchObject({ status: 'unknown', unknownReason: 'invalid-outline' });
        expect(classifyCoverage({ parcelM2: null, insideM2: 0 })).toMatchObject({ status: 'unknown' });
    });

    it('rounding past the parcel area still reads as all inside', () => {
        expect(classifyCoverage({ parcelM2: HA, insideM2: HA + 0.0001 })).toMatchObject({ status: 'inside', insideShare: 1 });
    });
});

describe('designationExpired', () => {
    it('is false on the last day and true after it', () => {
        const until = new Date('2028-10-21T00:00:00Z');
        expect(designationExpired(until, new Date('2028-10-21T00:00:00Z'))).toBe(false);
        expect(designationExpired(until, new Date('2028-10-21T00:00:01Z'))).toBe(true);
    });
});

describe('readNitrateZoneShapefile', () => {
    it('reads Windows-1251 names without a .cpg and splits multipolygons', async () => {
        const zip = await tinyShapefileZip([
            { name: 'Северна зона', polygons: [[squareRing(400_000, 4_800_000, 1000)], [squareRing(410_000, 4_800_000, 1000)]] },
            { name: 'Южна зона', polygons: [[squareRing(400_000, 4_700_000, 1000)]] },
        ]);
        const file = await readNitrateZoneShapefile(zip);
        expect(file.sourceSrid).toBe(32635);
        expect(file.zones.map((z) => [z.name, z.polygons.length])).toEqual([
            ['Северна зона', 2],
            ['Южна зона', 1],
        ]);
        // Coordinates stay in metres: PostGIS reprojects on write.
        expect(file.zones[0]!.polygons[0]!.coordinates[0]![0]![0]).toBeGreaterThan(1000);
    });

    it('refuses a file with no projection rather than guessing one', async () => {
        const zip = await tinyShapefileZip([{ name: 'Зона', polygons: [[squareRing(400_000, 4_800_000, 1000)]] }], { prj: null });
        await expect(readNitrateZoneShapefile(zip)).rejects.toThrow(/refusing to guess/);
    });
});
