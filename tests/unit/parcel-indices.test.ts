/**
 * «Риск» from our own Sentinel-2 pipeline (#3585), on synthetic scenes: a
 * 200 × 200 m parcel whose west half reads NDVI 0.75 and east half 0.5.
 *
 * What is pinned: which pixels belong to the parcel (centre inside, holes
 * out), the 2×2 averaging onto the 20 m grid, NDMI from B11, cloud judged over
 * the PARCEL, one pass per date, the composite's median, its percentiles and
 * share below the threshold, and the zone means.
 */
import { tiledTiff } from '../helpers/tiled-tiff';
import type { Sentinel2Scene } from '@/lib/imagery/sentinel2';
import {
    compositeOf,
    fieldMeans,
    parcelComposite,
    parcelGrid,
    parcelPasses,
    passMeans,
    zoneMeans,
    type ParcelFootprint,
    type ParcelImageryDeps,
} from '@/lib/imagery/parcel-indices';

const X0 = 500_000;
const Y0 = 4_800_000;
const T10 = [10, 0, X0, 0, -10, Y0];
const T20 = [20, 0, X0, 0, -20, Y0];

type Ring = Array<[number, number]>;
const rect = (x1: number, y1: number, x2: number, y2: number): Ring => [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]];

// The parcel: 200 × 200 m, 100 m in from the scene's corner → 10 × 10 pixels at 20 m.
const PARCEL: Ring = rect(X0 + 100, Y0 - 300, X0 + 300, Y0 - 100);
const third = 200 / 3;
const CELLS: Ring[] = Array.from({ length: 9 }, (_, i) => {
    const x = X0 + 100 + (i % 3) * third;
    const y = Y0 - 100 - Math.floor(i / 3) * third;
    return rect(x, y - third, x + third, y);
});
const FOOTPRINT: ParcelFootprint = { epsg: 32635, polygons: [[PARCEL]], cells: CELLS };
const BOX = { west: 27, south: 43, east: 27.01, north: 43.01 };

/** West of x = X0 + 200 the field is lusher. */
const westHalf10 = (c: number) => c < 20;

interface SceneSpec {
    id: string;
    date: string;
    /** SCL class per 20 m pixel. */
    scl?: (r: number, c: number) => number;
    nirWest?: number;
    nirEast?: number;
    red?: (r: number, c: number) => number;
}

/** A scene whose four bands are served from synthetic tiled TIFFs. */
function scene(spec: SceneSpec, files: Map<string, ReturnType<typeof tiledTiff>>): Sentinel2Scene {
    const band = (name: string, t: ReturnType<typeof tiledTiff>) => {
        const url = `${spec.id}/${name}`;
        files.set(url, t);
        return url;
    };
    return {
        id: spec.id,
        datetime: `${spec.date}T09:20:00Z`,
        cloudCover: 10,
        epsg: 32635,
        transform10: T10,
        transform20: T20,
        red: band('red', tiledTiff({ W: 64, H: 64, tile: 32, bits: 16, predictor: 2, value: spec.red ?? (() => 500) })),
        nir: band('nir', tiledTiff({ W: 64, H: 64, tile: 32, bits: 16, predictor: 2, value: (_r, c) => (westHalf10(c) ? spec.nirWest ?? 3500 : spec.nirEast ?? 1500) })),
        scl: band('scl', tiledTiff({ W: 32, H: 32, tile: 16, bits: 8, predictor: 1, value: spec.scl ?? (() => 4) })),
        swir16: band('swir', tiledTiff({ W: 32, H: 32, tile: 16, bits: 16, predictor: 2, value: () => 1500 })),
        dnOffset: 0,
    };
}

function deps(specs: SceneSpec[]): ParcelImageryDeps & { files: Map<string, ReturnType<typeof tiledTiff>> } {
    const files = new Map<string, ReturnType<typeof tiledTiff>>();
    const scenes = specs.map((s) => scene(s, files));
    return {
        files,
        searchScenes: async () => scenes,
        fetchRange: (url, start, end) => files.get(url)!.fetchRange(url, start, end),
    };
}

describe('parcelGrid', () => {
    it('takes a pixel by its CENTRE, and leaves a hole out', () => {
        expect(parcelGrid(T20, FOOTPRINT).insideCount).toBe(100);
        const withHole: ParcelFootprint = { ...FOOTPRINT, polygons: [[PARCEL, rect(X0 + 140, Y0 - 260, X0 + 260, Y0 - 140)]] };
        // The hole is 120 × 120 m: six pixel centres a side.
        expect(parcelGrid(T20, withHole).insideCount).toBe(100 - 36);
    });

    it('puts every inside pixel in exactly one zone', () => {
        const g = parcelGrid(T20, FOOTPRINT);
        const zoned = [...g.zone].filter((z) => z >= 0);
        expect(zoned).toHaveLength(g.insideCount);
    });
});

describe('parcelPasses', () => {
    it('averages 10 m red/NIR onto the 20 m grid and reads NDMI from B11', async () => {
        const [p] = await parcelPasses([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([{ id: 'A', date: '2026-06-10' }]));
        const [m] = passMeans([p!]);
        // West 3000/4000 = 0.75 and east 1000/2000 = 0.5, half each.
        expect(m).toEqual({ date: '2026-06-10', ndvi: 0.625, ndmi: 0.2 });
    });

    it('judges cloud over the PARCEL: half clear is kept, less is dropped', async () => {
        // SCL rows 5–14 cover the parcel; cloud (9) on its first 5 or 6 rows.
        const cloudyRows = (n: number) => (r: number) => (r >= 5 && r < 5 + n ? 9 : 4);
        const d = deps([
            { id: 'HALF', date: '2026-06-10', scl: (r) => cloudyRows(5)(r) },
            { id: 'MOST', date: '2026-06-15', scl: (r) => cloudyRows(6)(r) },
        ]);
        const passes = await parcelPasses([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', d);
        expect(passes.map((p) => [p.date, p.clearShare])).toEqual([['2026-06-10', 0.5]]);
        // The cloudy pixels are NaN, never 0: a cloud is not bare soil.
        expect([...passes[0]!.ndvi].filter((v) => !Number.isNaN(v))).toHaveLength(50);
        // The dropped scene cost an SCL read and nothing more.
        expect(d.files.get('MOST/red')!.fetchRange).not.toHaveBeenCalled();
    });

    it('keeps ONE pass per date — the clearer — and lists newest first', async () => {
        const passes = await parcelPasses([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([
            { id: 'OLD', date: '2026-06-05' },
            { id: 'DUP-CLOUDY', date: '2026-06-20', scl: (r) => (r === 5 ? 9 : 4) },
            { id: 'DUP-CLEAR', date: '2026-06-20' },
        ]));
        expect(passes.map((p) => [p.date, p.clearShare])).toEqual([['2026-06-20', 1], ['2026-06-05', 1]]);
    });

    it('treats a zero DN as no data rather than a reading', async () => {
        const [p] = await parcelPasses([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([
            // Every red pixel west of the middle is 0 (no data).
            { id: 'A', date: '2026-06-10', red: (_r, c) => (westHalf10(c) ? 0 : 500) },
        ]));
        expect(passMeans([p!])[0]!.ndvi).toBe(0.5);
    });

    it('skips a scene in a UTM zone the parcel has no footprint in', async () => {
        const d = deps([{ id: 'A', date: '2026-06-10' }]);
        const passes = await parcelPasses([{ ...FOOTPRINT, epsg: 32634 }], BOX, '2026-06-01', '2026-06-30', d);
        expect(passes).toEqual([]);
    });
});

describe('the composite', () => {
    it('is the per-pixel MEDIAN of the passes, and its field statistics', async () => {
        const passes = await parcelPasses([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([
            { id: 'A', date: '2026-06-05', nirWest: 3500 },
            { id: 'B', date: '2026-06-10', nirWest: 3500 },
            // One odd pass: the median ignores it.
            { id: 'C', date: '2026-06-15', nirWest: 500 },
        ]));
        const ndvi = compositeOf(passes, 'ndvi');
        expect(ndvi[parcelGrid(T20, FOOTPRINT).inside.indexOf(1)]).toBeCloseTo(0.75, 6);

        const m = fieldMeans(passes, passes[0]!.grid, { stressThreshold: 0.6 });
        expect(m).toMatchObject({ ndvi: 0.625, ndmi: 0.2, acquiredDate: '2026-06-15' });
        expect(m.withinField).toEqual({
            ndviP10: 0.5,
            ndviP50: 0.625,
            ndviP90: 0.75,
            belowThresholdShare: 0.5,
            threshold: 0.6,
            coverage: 1,
        });
    });

    it('reports coverage against the WHOLE parcel when part of it was never seen', async () => {
        // Rows 5–6 of the parcel are under cloud in the only pass: 80 % seen.
        const passes = await parcelPasses([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([
            { id: 'A', date: '2026-06-05', scl: (r) => (r === 5 || r === 6 ? 9 : 4) },
        ]));
        expect(fieldMeans(passes, passes[0]!.grid, { stressThreshold: 0.6 }).withinField?.coverage).toBe(0.8);
    });

    it('has no distribution when not asked for one, and nothing at all with no pass', () => {
        expect(fieldMeans([], { insideCount: 100 }, { stressThreshold: 0.6 })).toEqual({ ndvi: null, ndmi: null, acquiredDate: null, withinField: null });
    });

    it('gives each zone its own mean and clear-pixel count, west lusher than east', async () => {
        const passes = await parcelPasses([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([{ id: 'A', date: '2026-06-05' }]));
        const zones = zoneMeans(passes, passes[0]!.grid, BOX);
        const byZone = Object.fromEntries(zones.map((z) => [z.zone, z]));
        expect(byZone.W).toMatchObject({ ndvi: 0.75 });
        expect(byZone.E).toMatchObject({ ndvi: 0.5 });
        expect(zones.reduce((s, z) => s + z.clearPixels, 0)).toBe(100);
        // The cell box is the WGS84 ninth of the parcel's box.
        expect(byZone.NW!.bounds[0]).toBe(BOX.west);
        expect(byZone.NW!.bounds[3]).toBe(BOX.north);
    });

    it('parcelComposite reads once and returns both', async () => {
        const { means, zones } = await parcelComposite([FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([{ id: 'A', date: '2026-06-05' }]), { stressThreshold: 0.6 });
        expect(means.ndvi).toBe(0.625);
        expect(zones).toHaveLength(9);
    });
});
