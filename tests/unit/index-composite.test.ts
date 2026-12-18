/**
 * The satellite map layers from our own Sentinel-2 pipeline (#3595): the
 * block's 10 m composite for each index, its one-byte storage, the tile
 * render and the signed tile token.
 *
 * Synthetic scenes as in `parcel-indices.test.ts`: a 200 × 200 m parcel whose
 * west half reads NDVI 0.75 and east half 0.5.
 */
import { tiledTiff } from '../helpers/tiled-tiff';
import type { Sentinel2Scene } from '@/lib/imagery/sentinel2';
import { inNaturalZone, naturalZoneEpsg, type ParcelFootprint } from '@/lib/imagery/parcel-indices';
import { buildIndexComposite, parseComposite, serialiseComposite, type CompositeDeps, type IndexComposite } from '@/lib/imagery/index-composite';
import { rampColour, tileBox, tilePixels, utmFromLonLat, renderIndexTile } from '@/lib/imagery/index-tiles';
import { signTileToken, verifyTileToken } from '@/lib/imagery/tile-token';

const X0 = 500_000;
const Y0 = 4_800_000;
type Ring = Array<[number, number]>;
const rect = (x1: number, y1: number, x2: number, y2: number): Ring => [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]];
const PARCEL: Ring = rect(X0 + 100, Y0 - 300, X0 + 300, Y0 - 100);
const FOOTPRINT: ParcelFootprint = { epsg: 32635, polygons: [[PARCEL]], cells: [PARCEL] };
const BOX = { west: 26.99, south: 43.3, east: 27.01, north: 43.36 };

interface Spec { id: string; date: string; nirWest?: number; scl?: (r: number, c: number) => number; epsg?: number }

function deps(specs: Spec[]): CompositeDeps {
    const files = new Map<string, ReturnType<typeof tiledTiff>>();
    const band = (id: string, name: string, t: ReturnType<typeof tiledTiff>) => (files.set(`${id}/${name}`, t), `${id}/${name}`);
    const ten = (v: (r: number, c: number) => number) => tiledTiff({ W: 64, H: 64, tile: 32, bits: 16, predictor: 2, value: v });
    const twenty = (v: (r: number, c: number) => number, bits: 8 | 16 = 16) => tiledTiff({ W: 32, H: 32, tile: 16, bits, predictor: bits === 8 ? 1 : 2, value: v });
    const scenes: Sentinel2Scene[] = specs.map((s) => ({
        id: s.id,
        datetime: `${s.date}T09:20:00Z`,
        cloudCover: 10,
        epsg: s.epsg ?? 32635,
        transform10: [10, 0, X0, 0, -10, Y0],
        transform20: [20, 0, X0, 0, -20, Y0],
        red: band(s.id, 'red', ten(() => 500)),
        nir: band(s.id, 'nir', ten((_r, c) => (c < 20 ? s.nirWest ?? 3500 : 1500))),
        scl: band(s.id, 'scl', twenty(s.scl ?? (() => 4), 8)),
        swir16: band(s.id, 'swir', twenty(() => 1500)),
        green: band(s.id, 'green', ten(() => 700)),
        blue: band(s.id, 'blue', ten(() => 300)),
        rededge1: band(s.id, 'rededge1', twenty(() => 1200)),
        dnOffset: 0,
    }));
    return { searchScenes: async () => scenes, fetchRange: (url, a, b) => files.get(url)!.fetchRange(url, a, b) };
}

const at = (c: IndexComposite, row: number, col: number) => c.values[row * c.width + col]!;

describe('buildIndexComposite', () => {
    it('reads NDVI on the 10 m grid: 20 × 20 pixels, the two halves apart', async () => {
        const c = (await buildIndexComposite('ndvi', [FOOTPRINT], BOX, '2026-06-01', '2026-06-30', deps([{ id: 'A', date: '2026-06-10' }])))!;
        expect([c.width, c.height, c.pixelM, c.originX, c.originY]).toEqual([20, 20, 10, X0 + 100, Y0 - 100]);
        expect(at(c, 0, 0)).toBeCloseTo(0.75, 5);
        expect(at(c, 0, 19)).toBeCloseTo(0.5, 5);
        expect(c.acquiredDate).toBe('2026-06-10');
    });

    it('reads the 20 m bands for NDMI and NDRE, and EVI from reflectance', async () => {
        const d = deps([{ id: 'A', date: '2026-06-10' }]);
        const ndmi = (await buildIndexComposite('ndmi', [FOOTPRINT], BOX, 'a', 'b', d))!;
        expect(at(ndmi, 5, 5)).toBeCloseTo((3500 - 1500) / 5000, 5);
        const ndre = (await buildIndexComposite('ndre', [FOOTPRINT], BOX, 'a', 'b', d))!;
        expect(at(ndre, 5, 5)).toBeCloseTo((3500 - 1200) / 4700, 5);
        const gndvi = (await buildIndexComposite('gndvi', [FOOTPRINT], BOX, 'a', 'b', d))!;
        expect(at(gndvi, 5, 5)).toBeCloseTo((3500 - 700) / 4200, 5);
        const evi = (await buildIndexComposite('evi', [FOOTPRINT], BOX, 'a', 'b', d))!;
        expect(at(evi, 5, 5)).toBeCloseTo((2.5 * (0.35 - 0.05)) / (0.35 + 0.3 - 0.225 + 1), 5);
    });

    it('takes the per-pixel median across passes, and leaves cloud out', async () => {
        // The parcel's SCL rows are 5–14; cloud on the first five in pass B.
        const d = deps([
            { id: 'A', date: '2026-06-05', nirWest: 3500 },
            { id: 'B', date: '2026-06-10', nirWest: 1500, scl: (r) => (r >= 5 && r < 10 ? 9 : 4) },
            { id: 'C', date: '2026-06-20', nirWest: 2500 },
        ]);
        const c = (await buildIndexComposite('ndvi', [FOOTPRINT], BOX, 'a', 'b', d))!;
        expect(c.passes).toBe(3);
        // Top half: B is cloudy there, so the median of A and C.
        expect(at(c, 0, 0)).toBeCloseTo((0.75 + 2000 / 3000) / 2, 5);
        // Bottom half: all three, so C's.
        expect(at(c, 19, 0)).toBeCloseTo(2000 / 3000, 5);
        expect(c.acquiredDate).toBe('2026-06-20');
    });

    it('is null when no pass is clear enough', async () => {
        const d = deps([{ id: 'A', date: '2026-06-05', scl: () => 9 }]);
        expect(await buildIndexComposite('ndvi', [FOOTPRINT], BOX, 'a', 'b', d)).toBeNull();
    });

    it('keeps only the field\'s own UTM zone when the same pass comes twice', async () => {
        const other: ParcelFootprint = { ...FOOTPRINT, epsg: 32634 };
        const d = deps([
            { id: 'OWN', date: '2026-06-05' },
            { id: 'NEIGHBOUR', date: '2026-06-06', epsg: 32634 },
        ]);
        const c = (await buildIndexComposite('ndvi', [FOOTPRINT, other], BOX, 'a', 'b', d))!;
        expect([c.epsg, c.passes]).toEqual([32635, 1]);
    });
});

describe('naturalZoneEpsg / inNaturalZone', () => {
    it('names the zone by the box centre (Pleven is 35, Sofia\'s west is 34)', () => {
        expect(naturalZoneEpsg({ west: 24.6, east: 24.7, south: 43, north: 43.1 })).toBe(32635);
        expect(naturalZoneEpsg({ west: 23.1, east: 23.2, south: 42, north: 42.1 })).toBe(32634);
    });

    it('falls back to every scene when the own zone has none', () => {
        const fp = [{ ...FOOTPRINT, epsg: 32634 }, FOOTPRINT];
        expect(inNaturalZone([{ epsg: 32634 }], fp, BOX)).toEqual([{ epsg: 32634 }]);
        expect(inNaturalZone([{ epsg: 32634 }, { epsg: 32635 }], fp, BOX)).toEqual([{ epsg: 32635 }]);
    });
});

describe('serialiseComposite / parseComposite', () => {
    it('stores one byte a pixel and comes back within a step', async () => {
        const c = (await buildIndexComposite('ndvi', [FOOTPRINT], BOX, 'a', 'b', deps([{ id: 'A', date: '2026-06-10' }])))!;
        c.values[3] = Number.NaN;
        const back = parseComposite(serialiseComposite(c));
        expect(back.width).toBe(c.width);
        expect(Number.isNaN(back.values[3]!)).toBe(true);
        for (let i = 0; i < c.values.length; i++) if (i !== 3) expect(Math.abs(back.values[i]! - c.values[i]!)).toBeLessThan(0.005);
    });
});

describe('utmFromLonLat', () => {
    // Reference values from PostGIS ST_Transform (EPSG 4326 → 326xx).
    it.each([
        [27, 43, 35, 500_000.0, 4_760_814.796],
        [24.62, 43.41, 35, 307_301.777, 4_809_097.444],
        [23.1, 42.2, 34, 673_375.205, 4_674_117.124],
    ])('(%p, %p) in zone %p', (lon, lat, zone, x, y) => {
        const [ux, uy] = utmFromLonLat(lon, lat, zone);
        expect(ux).toBeCloseTo(x, 2);
        expect(uy).toBeCloseTo(y, 2);
    });
});

describe('tiles', () => {
    it('tileBox: zoom 0 is the whole Mercator world', () => {
        const [w, s, e, n] = tileBox(0, 0, 0);
        expect([w, e]).toEqual([-180, 180]);
        expect(n).toBeCloseTo(85.0511, 3);
        expect(s).toBeCloseTo(-85.0511, 3);
    });

    it('rampColour: the window\'s ends are the ramp\'s ends, and it clamps', () => {
        expect(rampColour('ndvi', 0)).toEqual([0xa5, 0x00, 0x26]);
        expect(rampColour('ndvi', 0.8)).toEqual([0x00, 0x68, 0x37]);
        expect(rampColour('ndvi', 5)).toEqual([0x00, 0x68, 0x37]);
        expect(rampColour('ndmi', -1)).toEqual([0xa5, 0x00, 0x26]);
    });

    const Z = 15;
    const tileOf = (lon: number, lat: number, z: number) => {
        const n = 2 ** z;
        const r = (lat * Math.PI) / 180;
        return [Math.floor(((lon + 180) / 360) * n), Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n)] as const;
    };
    const [TX, TY] = tileOf(24.62, 43.41, Z);
    const [TW, TS, TE, TN] = tileBox(Z, TX, TY);

    /** A 1 km square composite centred on the tile near Pleven, west half 0.8, east half 0. */
    function pleven(): IndexComposite {
        const [x, y] = utmFromLonLat((TW + TE) / 2, (TS + TN) / 2, 35);
        const width = 100, height = 100;
        const values = new Float32Array(width * height).map((_v, i) => ((i % width) < 50 ? 0.8 : 0));
        return { index: 'ndvi', epsg: 32635, originX: x - 500, originY: y + 500, pixelM: 10, width, height, values, box: { west: TW, south: TS, east: TE, north: TN }, acquiredDate: '2026-06-10', passes: 1 };
    }

    it('paints the composite in its place: green west, red east, clear beyond', () => {
        const px = tilePixels(pleven(), Z, TX, TY)!;
        const rgba = (col: number, row: number) => {
            const o = (row * 256 + col) * 4;
            return [px[o], px[o + 1], px[o + 2], px[o + 3]];
        };
        // The tile is ~880 m across here, so the square overhangs it: the
        // west half green, the east half red, and no pixel clear.
        expect(rgba(60, 128)).toEqual([0x00, 0x68, 0x37, 255]);
        expect(rgba(196, 128)).toEqual([0xa5, 0x00, 0x26, 255]);
    });

    it('leaves the tile clear where the composite stops', () => {
        // A 200 m square in the middle: the corners are off it.
        const c = { ...pleven(), width: 20, height: 20 };
        const [x, y] = utmFromLonLat((TW + TE) / 2, (TS + TN) / 2, 35);
        c.originX = x - 100;
        c.originY = y + 100;
        c.values = new Float32Array(400).fill(0.8);
        const px = tilePixels(c, Z, TX, TY)!;
        expect(px[(128 * 256 + 128) * 4 + 3]).toBe(255);
        expect(px[(5 * 256 + 5) * 4 + 3]).toBe(0);
    });

    it('is null for a tile that misses the fields, and a PNG for one that hits them', async () => {
        expect(tilePixels(pleven(), Z, 0, 0)).toBeNull();
        const png = (await renderIndexTile(pleven(), Z, TX, TY))!;
        expect(png.subarray(1, 4).toString()).toBe('PNG');
    });
});

describe('tile token', () => {
    const SECRET = 'a-test-secret-of-sufficient-length'; // pragma: allowlist secret -- test fixture, signs nothing real
    const NOW = new Date('2026-12-18T12:00:00Z');
    const claims = { t: 'tenant-1', l: 'loc-1', i: 'ndvi' as const, d: '2026-12-18', e: NOW.getTime() / 1000 + 3600 };

    it('round-trips', () => {
        expect(verifyTileToken(signTileToken(claims, SECRET), NOW, SECRET)).toEqual(claims);
    });

    it('refuses an expired, forged, re-pointed or foreign-key token', () => {
        expect(verifyTileToken(signTileToken({ ...claims, e: NOW.getTime() / 1000 - 1 }, SECRET), NOW, SECRET)).toBeNull();
        const [, mac] = signTileToken(claims, SECRET).split('.');
        const other = Buffer.from(JSON.stringify({ ...claims, t: 'tenant-2' })).toString('base64url');
        expect(verifyTileToken(`${other}.${mac}`, NOW, SECRET)).toBeNull();
        expect(verifyTileToken(signTileToken(claims, `${SECRET}-other`), NOW, SECRET)).toBeNull();
        expect(verifyTileToken('nonsense', NOW, SECRET)).toBeNull();
        expect(verifyTileToken(signTileToken({ ...claims, i: 'xyz' as never }, SECRET), NOW, SECRET)).toBeNull();
    });
});
