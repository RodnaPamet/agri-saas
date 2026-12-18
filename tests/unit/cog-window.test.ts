/**
 * The tiled cloud-optimised GeoTIFF window reader (#3582): a small synthetic
 * tiled TIFF — uint16 and uint8, with and without the predictor — read back
 * exactly, fetching only the tiles a window touches.
 */
import { deflateSync } from 'node:zlib';
import { readCogWindow } from '@/lib/imagery/cog-window';

function tiledTiff(opts: { W: number; H: number; tile: number; bits: 8 | 16; predictor: 1 | 2; value: (r: number, c: number) => number }) {
    const { W, H, tile, bits, predictor, value } = opts;
    const across = Math.ceil(W / tile);
    const down = Math.ceil(H / tile);
    const bytes = bits / 8;
    const tiles: Buffer[] = [];
    for (let tr = 0; tr < down; tr++) {
        for (let tc = 0; tc < across; tc++) {
            const raw = Buffer.alloc(tile * tile * bytes);
            for (let r = 0; r < tile; r++) {
                let prev = 0;
                for (let c = 0; c < tile; c++) {
                    const R = tr * tile + r;
                    const C = tc * tile + c;
                    const v = R < H && C < W ? value(R, C) : 0;
                    const stored = predictor === 2 ? (v - prev) & (bits === 16 ? 0xffff : 0xff) : v;
                    prev = v;
                    if (bits === 16) raw.writeUInt16LE(stored, (r * tile + c) * 2);
                    else raw.writeUInt8(stored, r * tile + c);
                }
            }
            tiles.push(deflateSync(raw));
        }
    }
    const n = tiles.length;
    const entries: Array<[number, number, number, number]> = [];
    const header = Buffer.alloc(8);
    header.write('II', 0, 'latin1');
    header.writeUInt16LE(42, 2);
    header.writeUInt32LE(8, 4);
    const tagCount = 11;
    const ifdSize = 2 + tagCount * 12 + 4;
    const offsAt = 8 + ifdSize;
    const cntsAt = offsAt + n * 4;
    let dataAt = cntsAt + n * 4;
    const offsets: number[] = [];
    for (const t of tiles) { offsets.push(dataAt); dataAt += t.length; }
    entries.push([256, 4, 1, W], [257, 4, 1, H], [258, 3, 1, bits], [259, 3, 1, 8], [277, 3, 1, 1], [317, 3, 1, predictor],
        [322, 3, 1, tile], [323, 3, 1, tile], [324, 4, n, n === 1 ? offsets[0]! : offsAt], [325, 4, n, n === 1 ? tiles[0]!.length : cntsAt], [339, 3, 1, 1]);
    const ifd = Buffer.alloc(ifdSize);
    ifd.writeUInt16LE(tagCount, 0);
    entries.forEach(([tag, type, count, v], i) => {
        const at = 2 + i * 12;
        ifd.writeUInt16LE(tag, at); ifd.writeUInt16LE(type, at + 2); ifd.writeUInt32LE(count, at + 4);
        if (type === 3) ifd.writeUInt16LE(v, at + 8); else ifd.writeUInt32LE(v, at + 8);
    });
    const offs = Buffer.alloc(n * 4); offsets.forEach((o, i) => offs.writeUInt32LE(o, i * 4));
    const cnts = Buffer.alloc(n * 4); tiles.forEach((t, i) => cnts.writeUInt32LE(t.length, i * 4));
    const file = Buffer.concat([header, ifd, offs, cnts, ...tiles]);
    const tileReads: number[] = [];
    const fetchRange = jest.fn(async (_u: string, s: number, e: number) => {
        const k = offsets.indexOf(s);
        if (k >= 0) tileReads.push(k);
        return file.subarray(s, Math.min(e + 1, file.length));
    });
    return { fetchRange, tileReads };
}

describe('readCogWindow', () => {
    const value = (r: number, c: number) => (r * 131 + c * 7) % 4000;

    it('reads a 16-bit window across tile edges, undoing the predictor', async () => {
        const t = tiledTiff({ W: 100, H: 90, tile: 32, bits: 16, predictor: 2, value });
        const w = await readCogWindow('u', { col0: 20, row0: 25, col1: 45, row1: 40 }, t.fetchRange);
        expect(w).toMatchObject({ width: 25, height: 15, bits: 16 });
        for (let r = 0; r < 15; r++) for (let c = 0; c < 25; c++) expect(w.data[r * 25 + c]).toBe(value(25 + r, 20 + c));
        // Columns 20–44 and rows 25–39 touch tiles (0,0) (0,1) (1,0) (1,1) of a 4-wide grid.
        expect(t.tileReads.sort((a, b) => a - b)).toEqual([0, 1, 4, 5]);
    });

    it('reads 8-bit without the predictor', async () => {
        const t = tiledTiff({ W: 64, H: 64, tile: 32, bits: 8, predictor: 1, value: (r, c) => (r + c) % 13 });
        const w = await readCogWindow('u', { col0: 30, row0: 30, col1: 34, row1: 33 }, t.fetchRange);
        expect(w.bits).toBe(8);
        expect([...w.data]).toEqual([0, 1, 2, 3, 1, 2, 3, 4, 2, 3, 4, 5].map((_, i) => ((30 + Math.floor(i / 4)) + (30 + (i % 4))) % 13));
    });

    it('pixels past the image edge read as 0', async () => {
        const t = tiledTiff({ W: 40, H: 40, tile: 32, bits: 16, predictor: 2, value: () => 7 });
        const w = await readCogWindow('u', { col0: 38, row0: 0, col1: 42, row1: 1 }, t.fetchRange);
        expect([...w.data]).toEqual([7, 7, 0, 0]);
    });

    it('refuses a window larger than a field', async () => {
        const t = tiledTiff({ W: 64, H: 64, tile: 32, bits: 8, predictor: 1, value: () => 1 });
        await expect(readCogWindow('u', { col0: 0, row0: 0, col1: 3000, row1: 3000 }, t.fetchRange)).rejects.toThrow(/larger than one field/);
    });
});
