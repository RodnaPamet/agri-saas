/**
 * The canopy-height window reader (#3575): the tile naming and origin match
 * the real file over the owner's fields, and a window read from a synthetic
 * BigTIFF — built on demand, never in memory whole — decodes the predictor and
 * deflate exactly, reading only the rows it needs.
 */
import { fakeChmTile as fakeTile } from '../helpers/fake-chm-tile';
import {
    CHM_PIXEL_M,
    chmTileKey,
    chmTileOrigin,
    chmWindowRasterHex,
    readChmWindow,
    toMercator,
} from '@/lib/terrain/canopy-height';

describe('tile naming and placement', () => {
    it('names the tile over 15655-19 as the real file does', () => {
        expect(chmTileKey(24.6, 43.4)).toBe('120322032');
    });

    it("puts its corner where the file's own tiepoint does", () => {
        // Read from the real tile's GeoTIFF tags (2026-12-18).
        const o = chmTileOrigin('120322032');
        expect(o.x).toBeCloseTo(2661231.5767766964, 3);
        expect(o.y).toBeCloseTo(5400734.670517413, 3);
        expect(CHM_PIXEL_M).toBeCloseTo(1.1943285669558747, 10);
    });
});

describe('readChmWindow', () => {
    const key = '120322032';
    const o = chmTileOrigin(key);
    // A window of columns 1000–1009, rows 2000–2004.
    const box = {
        west: o.x + 1000 * CHM_PIXEL_M + 0.01,
        east: o.x + 1010 * CHM_PIXEL_M - 0.01,
        north: o.y - 2000 * CHM_PIXEL_M - 0.01,
        south: o.y - 2005 * CHM_PIXEL_M + 0.01,
    };
    const h = (r: number, c: number) => (r * 7 + c * 3) % 31;

    it('decodes exactly the window, undoing the predictor across the columns to its left', async () => {
        const { fetchRange, rowsRead } = fakeTile(h);
        const w = await readChmWindow(key, box, fetchRange);
        expect({ width: w.width, height: w.height }).toEqual({ width: 10, height: 5 });
        expect(w.originX).toBeCloseTo(o.x + 1000 * CHM_PIXEL_M, 6);
        expect(w.originY).toBeCloseTo(o.y - 2000 * CHM_PIXEL_M, 6);
        for (let r = 0; r < 5; r++) for (let c = 0; c < 10; c++) expect(w.heights[r * 10 + c]).toBe(h(2000 + r, 1000 + c));
        // Only the window's rows were fetched — not the tile.
        expect([...rowsRead].sort((a, b) => a - b)).toEqual([2000, 2001, 2002, 2003, 2004]);
    });

    it('reads a file without the predictor too', async () => {
        const { fetchRange } = fakeTile(h, { predictor: 1 });
        const w = await readChmWindow(key, box, fetchRange);
        expect(w.heights[0]).toBe(h(2000, 1000));
        expect(w.heights[49]).toBe(h(2004, 1009));
    });

    it('refuses a window larger than a field', async () => {
        const { fetchRange } = fakeTile(h);
        await expect(readChmWindow(key, { west: o.x, east: o.x + 6000 * CHM_PIXEL_M, north: o.y, south: o.y - 6000 * CHM_PIXEL_M }, fetchRange))
            .rejects.toThrow(/larger than one field/);
    });

    it('refuses a box outside the tile', async () => {
        const { fetchRange } = fakeTile(h);
        const [x, y] = toMercator(2.35, 48.85);
        await expect(readChmWindow(key, { west: x, east: x + 10, south: y, north: y + 10 }, fetchRange)).rejects.toThrow(/outside the tile/);
    });
});

describe('chmWindowRasterHex', () => {
    it('writes a one-band 8BUI raster in EPSG:3857 with the heights row-major', () => {
        const hex = chmWindowRasterHex({
            tileKey: 'k', width: 2, height: 1, originX: 10, originY: 20, pixelM: 1.5, heights: new Uint8Array([3, 7]),
        });
        const b = Buffer.from(hex, 'hex');
        expect(b.readUInt8(0)).toBe(1);
        expect(b.readUInt16LE(3)).toBe(1);
        expect(b.readDoubleLE(5)).toBe(1.5);
        expect(b.readDoubleLE(13)).toBe(-1.5);
        expect(b.readInt32LE(53)).toBe(3857);
        expect(b.readUInt16LE(57)).toBe(2);
        expect(b.readUInt16LE(59)).toBe(1);
        expect(b.readUInt8(61)).toBe(4);
        expect([...b.subarray(63)]).toEqual([3, 7]);
    });
});
