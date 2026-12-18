/**
 * How steep a street is (#3597), on synthetic GLO-30 tiles: float32 samples
 * stored with the floating-point predictor (3), as the real tiles are. A
 * tilted plane makes bilinear interpolation exact, so heights and grades are
 * checked against arithmetic rather than against the code.
 */
import { deflateSync } from 'node:zlib';
import { readCogWindow } from '@/lib/imagery/cog-window';
import { demTileKey, demTileUrl } from '@/lib/terrain/dem-tiles';
import {
    densify,
    elevationsAt,
    gradeOf,
    haversineM,
    NoElevationError,
    profileFromHeights,
    streetProfile,
} from '@/lib/terrain/street-profile';

/** A tiled float32 TIFF with predictor 3, the GLO-30 layout. */
function floatTiff(W: number, H: number, tile: number, value: (r: number, c: number) => number) {
    const across = Math.ceil(W / tile);
    const down = Math.ceil(H / tile);
    const tiles: Buffer[] = [];
    for (let tr = 0; tr < down; tr++) for (let tc = 0; tc < across; tc++) {
        const raw = Buffer.alloc(tile * tile * 4);
        for (let r = 0; r < tile; r++) {
            const row = Buffer.alloc(tile * 4);
            for (let c = 0; c < tile; c++) row.writeFloatLE(tr * tile + r < H && tc * tile + c < W ? value(tr * tile + r, tc * tile + c) : 0, c * 4);
            // Byte planes, most significant first, then differenced.
            const planes = Buffer.alloc(tile * 4);
            for (let c = 0; c < tile; c++) for (let b = 0; b < 4; b++) planes[(3 - b) * tile + c] = row[c * 4 + b]!;
            for (let k = tile * 4 - 1; k > 0; k--) planes[k] = (planes[k]! - planes[k - 1]! + 256) & 0xff;
            planes.copy(raw, r * tile * 4);
        }
        tiles.push(deflateSync(raw));
    }
    const n = tiles.length;
    const tagCount = 11;
    const ifdSize = 2 + tagCount * 12 + 4;
    const offsAt = 8 + ifdSize;
    let dataAt = offsAt + n * 8;
    const offsets = tiles.map((t) => { const o = dataAt; dataAt += t.length; return o; });
    const head = Buffer.alloc(8);
    head.write('II', 0, 'latin1'); head.writeUInt16LE(42, 2); head.writeUInt32LE(8, 4);
    const entries: Array<[number, number, number, number]> = [[256, 4, 1, W], [257, 4, 1, H], [258, 3, 1, 32], [259, 3, 1, 8], [277, 3, 1, 1], [317, 3, 1, 3],
        [322, 3, 1, tile], [323, 3, 1, tile], [324, 4, n, n === 1 ? offsets[0]! : offsAt], [325, 4, n, n === 1 ? tiles[0]!.length : offsAt + n * 4], [339, 3, 1, 3]];
    const ifd = Buffer.alloc(ifdSize);
    ifd.writeUInt16LE(tagCount, 0);
    entries.forEach(([tag, type, count, v], i) => {
        const at = 2 + i * 12;
        ifd.writeUInt16LE(tag, at); ifd.writeUInt16LE(type, at + 2); ifd.writeUInt32LE(count, at + 4);
        if (type === 3) ifd.writeUInt16LE(v, at + 8); else ifd.writeUInt32LE(v, at + 8);
    });
    const offs = Buffer.alloc(n * 8);
    offsets.forEach((o, i) => offs.writeUInt32LE(o, i * 4));
    tiles.forEach((t, i) => offs.writeUInt32LE(t.length, n * 4 + i * 4));
    return Buffer.concat([head, ifd, offs, ...tiles]);
}

/** Serve files by URL; anything else is a missing tile. */
function server(files: Record<string, Buffer>) {
    return jest.fn(async (url: string, start: number, end: number) => {
        const f = files[url];
        if (!f) throw new Error(`sentinel: ${url} answered 404 to a range request`);
        return f.subarray(start, Math.min(end + 1, f.length));
    });
}

// Tile N43_E024, 64 × 64 samples (1/64° apart): height rises 2 m per row
// southward and 1 m per column eastward. Sample (0, 0) sits at 44°N 24°E.
const W = 64;
const plane = (r: number, c: number) => 500 + 2 * r + c;
const files = { [demTileUrl('N43_E024')]: floatTiff(W, W, 32, plane) };
const heightAt = (lon: number, lat: number) => plane((44 - lat) * W, (lon - 24) * W);

describe('the float32 reader', () => {
    it('undoes the floating-point predictor exactly', async () => {
        const w = await readCogWindow(demTileUrl('N43_E024'), { col0: 30, row0: 30, col1: 36, row1: 34 }, server(files));
        expect(w.bits).toBe(32);
        expect(w.data[0]).toBe(plane(30, 30));
        expect(w.data[w.width * 3 + 5]).toBe(plane(33, 35));
    });
});

describe('elevationsAt', () => {
    it('is bilinear between the four samples around a point', async () => {
        const pts: Array<[number, number]> = [[24.4, 43.6], [24.41, 43.59], [24.123, 43.877]];
        const h = await elevationsAt(pts, server(files));
        pts.forEach(([lon, lat], i) => expect(h[i]).toBeCloseTo(heightAt(lon, lat), 3));
    });

    it('names a missing tile rather than inventing a height', async () => {
        await expect(elevationsAt([[10.5, 54.5]], server(files))).rejects.toBeInstanceOf(NoElevationError);
        expect(demTileKey(54.5, 10.5)).toBe('N54_E010');
    });
});

describe('the grade', () => {
    it('reads % and degrees', () => {
        expect(gradeOf(10, 100)).toEqual({ percent: 10, degrees: 5.7 });
        expect(gradeOf(-100, 100)).toEqual({ percent: 100, degrees: 45 });
        expect(gradeOf(5, 0)).toEqual({ percent: 0, degrees: 0 });
    });

    it('densifies every 10 m and keeps the last vertex', () => {
        const line: Array<[number, number]> = [[24.4, 43.6], [24.4, 43.6015]];
        const pts = densify(line);
        const length = haversineM(line[0]!, line[1]!);
        expect(pts[0]!.distanceM).toBe(0);
        expect(pts[1]!.distanceM).toBe(10);
        expect(pts[pts.length - 1]!.distanceM).toBeCloseTo(length, 6);
        expect(pts.length).toBe(Math.floor(length / 10) + 2);
    });

    it('finds the steepest 100 m, counts climb and descent, and draws the stretch', () => {
        // Flat 200 m, a 20 m rise over the next 100 m, then 50 m down to −5 m.
        const points = Array.from({ length: 36 }, (_, i) => ({ distanceM: i * 10, at: [i, 0] as [number, number] }));
        const heights = points.map((p) => (p.distanceM <= 200 ? 0 : p.distanceM <= 300 ? (p.distanceM - 200) / 5 : 20 - (p.distanceM - 300) / 2));
        const p = profileFromHeights(points, heights);
        expect(p.lengthM).toBe(350);
        expect(p.climbM).toBe(20);
        expect(p.descentM).toBe(25);
        // It ends 5 m below where it starts: 5 / 350 = 1.4 % down.
        expect(p.overall).toMatchObject({ percent: 1.4, uphillFromStart: false });
        // The 50 % descent is only 50 m long, so no 100 m window holds it:
        // 250→350 drops 15 m (15 %), and the 200→300 rise of 20 m wins.
        expect(p.steepest).toMatchObject({ fromM: 200, toM: 300, percent: 20, uphillFromStart: true });
        expect(p.steepest.line).toHaveLength(11);
    });

    it('a whole street on the synthetic hill: grade from the plane', async () => {
        // Due south 0.02° (≈2.2 km): 2 m per 1/64° row → 2.56 m rise.
        const line: Array<[number, number]> = [[24.5, 43.6], [24.5, 43.58]];
        const p = await streetProfile(line, server(files));
        const rise = heightAt(24.5, 43.58) - heightAt(24.5, 43.6);
        expect(p.endElevationM - p.startElevationM).toBe(Math.round(heightAt(24.5, 43.58)) - Math.round(heightAt(24.5, 43.6)));
        expect(p.overall.percent).toBeCloseTo(Math.round((rise / haversineM(line[0]!, line[1]!)) * 1000) / 10, 1);
        expect(p.overall.uphillFromStart).toBe(true);
    });
});
