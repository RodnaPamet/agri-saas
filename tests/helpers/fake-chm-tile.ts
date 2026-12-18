/**
 * A fake 65 536² Meta canopy-height tile served by byte ranges (#3575), built
 * on demand — never in memory whole. Rows are deflated at level 0 (stored
 * blocks), so every row has the same length and offsets are arithmetic.
 */
import { deflateSync } from 'node:zlib';

/** A fake 65 536² tile served by ranges, with heights from `h(row, col)`. */
export function fakeChmTile(h: (row: number, col: number) => number, opts: { predictor?: number } = {}) {
    const N = 65_536;
    const predictor = opts.predictor ?? 2;
    const encodeRow = (r: number) => {
        const raw = Buffer.alloc(N);
        let prev = 0;
        for (let c = 0; c < N; c++) {
            const v = h(r, c) & 0xff;
            raw[c] = predictor === 2 ? (v - prev) & 0xff : v;
            prev = v;
        }
        // Level 0 (stored blocks): every row compresses to the same length, so
        // offsets are arithmetic and no row has to be built to place another.
        return deflateSync(raw, { level: 0 });
    };
    const S = encodeRow(0).length;
    const tags: Array<[number, number, number, bigint]> = [
        [256, 4, 1, BigInt(N)], [257, 4, 1, BigInt(N)], [258, 3, 1, 8n], [259, 3, 1, 8n], [277, 3, 1, 1n],
        [278, 3, 1, 1n], [317, 3, 1, BigInt(predictor)], [273, 16, N, 0n], [279, 16, N, 0n],
    ];
    const IFD = 16;
    const OFFS = IFD + 8 + tags.length * 20 + 8;
    const CNTS = OFFS + N * 8;
    const STRIPS = CNTS + N * 8;
    tags.find((t) => t[0] === 273)![3] = BigInt(OFFS);
    tags.find((t) => t[0] === 279)![3] = BigInt(CNTS);

    const head = Buffer.alloc(16);
    head.write('II', 0, 'latin1');
    head.writeUInt16LE(43, 2);
    head.writeUInt16LE(8, 4);
    head.writeBigUInt64LE(BigInt(IFD), 8);
    const ifd = Buffer.alloc(8 + tags.length * 20 + 8);
    ifd.writeBigUInt64LE(BigInt(tags.length), 0);
    tags.forEach(([tag, type, count, value], i) => {
        const at = 8 + i * 20;
        ifd.writeUInt16LE(tag, at);
        ifd.writeUInt16LE(type, at + 2);
        ifd.writeBigUInt64LE(BigInt(count), at + 4);
        if (type === 3) ifd.writeUInt16LE(Number(value), at + 12);
        else if (type === 4) ifd.writeUInt32LE(Number(value), at + 12);
        else ifd.writeBigUInt64LE(value, at + 12);
    });

    const rowsRead = new Set<number>();
    const byteAt = (pos: number): number => {
        if (pos < 16) return head[pos]!;
        if (pos < OFFS) return ifd[pos - IFD]!;
        if (pos < CNTS) {
            const i = Math.floor((pos - OFFS) / 8);
            const b = Buffer.alloc(8);
            b.writeBigUInt64LE(BigInt(STRIPS + i * S));
            return b[(pos - OFFS) % 8]!;
        }
        if (pos < STRIPS) {
            const b = Buffer.alloc(8);
            b.writeBigUInt64LE(BigInt(S));
            return b[(pos - CNTS) % 8]!;
        }
        throw new Error('byteAt is for the index only');
    };
    const fetchRange = jest.fn(async (_url: string, start: number, end: number) => {
        if (start >= STRIPS) {
            const r0 = Math.floor((start - STRIPS) / S);
            const r1 = Math.floor((end - STRIPS) / S);
            const parts: Buffer[] = [];
            for (let r = r0; r <= r1; r++) {
                rowsRead.add(r);
                parts.push(encodeRow(r));
            }
            const all = Buffer.concat(parts);
            return all.subarray(start - STRIPS - r0 * S, end - STRIPS - r0 * S + 1);
        }
        const out = Buffer.alloc(end - start + 1);
        for (let p = start; p <= end; p++) out[p - start] = byteAt(p);
        return out;
    });
    return { fetchRange, rowsRead };
}

