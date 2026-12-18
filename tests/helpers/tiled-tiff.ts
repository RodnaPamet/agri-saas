/**
 * A small synthetic tiled GeoTIFF (deflate, optional horizontal predictor),
 * served through a recording range fetch — what `readCogWindow` reads on AWS.
 * Shared by the COG reader's test (#3582) and the «Риск» readers' (#3585).
 */
import { deflateSync } from 'node:zlib';

export function tiledTiff(opts: { W: number; H: number; tile: number; bits: 8 | 16; predictor: 1 | 2; value: (r: number, c: number) => number }) {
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
