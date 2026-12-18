/**
 * A window of a TILED cloud-optimised GeoTIFF, read over HTTP range requests
 * (#3582, roadmap step 6). The Sentinel-2 L2A bands on the public
 * `sentinel-cogs` bucket are classic TIFFs, tiled (1024² at 10 m, 512² at
 * 20 m), deflate with horizontal-differencing predictor, uint16 or uint8 —
 * so a field is one to four tiles of a 10 980² band, a megabyte or two,
 * instead of the band.
 *
 * Also 32-bit float with the floating-point predictor (3), which is how the
 * Copernicus GLO-30 elevation tiles are stored (#3597).
 *
 * Full resolution only (the first directory): overviews are not read. The
 * canopy map's strip reader (`canopy-height.ts`) is the sibling for one-row
 * strips; this one is for tiles.
 */
import { inflateSync } from 'node:zlib';

/** Fetch bytes [start, end] inclusive. */
export type RangeFetch = (url: string, start: number, end: number) => Promise<Buffer>;

export interface PixelWindow {
    col0: number;
    row0: number;
    /** Exclusive. */
    col1: number;
    row1: number;
}

export interface TiffWindow {
    width: number;
    height: number;
    bits: 8 | 16 | 32;
    /** Row-major, `width × height`. Pixels outside the image are 0. */
    data: Uint8Array | Uint16Array | Float32Array;
}

interface TileLayout {
    width: number;
    height: number;
    tileW: number;
    tileH: number;
    /** 32 only as IEEE float (SampleFormat 3). */
    bits: 8 | 16 | 32;
    predictor: number;
    offsets: number[];
    counts: number[];
}

/** Hard ceiling on one window: a field, not a scene. */
export const COG_MAX_WINDOW_PX = 2048 * 2048;

const TYPE_BYTES: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 16: 8 };

/**
 * Headers by URL. A COG on the open-data buckets never changes, and a street
 * or a field reads the same few files many times, so the header and tile
 * offsets are fetched once per process. Bounded, oldest out.
 */
const layoutsByFetch = new WeakMap<RangeFetch, Map<string, Promise<TileLayout>>>();
const LAYOUT_CACHE_MAX = 64;

function readLayout(url: string, fetchRange: RangeFetch): Promise<TileLayout> {
    // Per fetch function as well as per URL: a test's synthetic file under a
    // reused name must not be answered from another test's header.
    let layouts = layoutsByFetch.get(fetchRange);
    if (!layouts) layoutsByFetch.set(fetchRange, (layouts = new Map()));
    const hit = layouts.get(url);
    if (hit) return hit;
    const p = readLayoutUncached(url, fetchRange);
    // A failed read is not remembered: the next caller tries again.
    p.catch(() => layouts!.delete(url));
    layouts.set(url, p);
    if (layouts.size > LAYOUT_CACHE_MAX) layouts.delete(layouts.keys().next().value!);
    return p;
}

/** The full-resolution image's size, from the header alone. */
export async function readCogSize(url: string, fetchRange: RangeFetch): Promise<{ width: number; height: number }> {
    const L = await readLayout(url, fetchRange);
    return { width: L.width, height: L.height };
}

/**
 * The floating-point predictor (TIFF Technical Note 3): each row's bytes are
 * stored as byte planes, most significant first, then differenced byte by
 * byte. Undo the differencing, then put each sample's bytes back
 * little-endian.
 */
function undoFloatPredictor(raw: Buffer, tileW: number, tileH: number): Float32Array {
    const out = new Float32Array(tileW * tileH);
    const bytes = new Uint8Array(out.buffer);
    const rowBytes = tileW * 4;
    for (let r = 0; r < tileH; r++) {
        const row = raw.subarray(r * rowBytes, (r + 1) * rowBytes);
        for (let k = 1; k < rowBytes; k++) row[k] = (row[k]! + row[k - 1]!) & 0xff;
        for (let c = 0; c < tileW; c++) {
            for (let b = 0; b < 4; b++) bytes[(r * tileW + c) * 4 + b] = row[(3 - b) * tileW + c]!;
        }
    }
    return out;
}

async function readLayoutUncached(url: string, fetchRange: RangeFetch): Promise<TileLayout> {
    // The header and the first directory sit at the front of a COG.
    const head = await fetchRange(url, 0, 65_535);
    if (head.toString('latin1', 0, 2) !== 'II') throw new Error('cog: not a little-endian TIFF');
    const magic = head.readUInt16LE(2);
    const big = magic === 43;
    if (!big && magic !== 42) throw new Error(`cog: not a TIFF (magic ${magic})`);
    let buf = head;
    const ensure = async (end: number) => {
        if (end > buf.length) buf = Buffer.concat([buf, await fetchRange(url, buf.length, Math.max(end, buf.length + 65_535) - 1)]);
    };
    const ifdAt = big ? Number(head.readBigUInt64LE(8)) : head.readUInt32LE(4);
    await ensure(ifdAt + 8);
    const n = big ? Number(buf.readBigUInt64LE(ifdAt)) : buf.readUInt16LE(ifdAt);
    const entry = big ? 20 : 12;
    const first = ifdAt + (big ? 8 : 2);
    await ensure(first + n * entry);

    const tags = new Map<number, { type: number; count: number; at: number }>();
    for (let i = 0; i < n; i++) {
        const e = first + i * entry;
        const type = buf.readUInt16LE(e + 2);
        const count = big ? Number(buf.readBigUInt64LE(e + 4)) : buf.readUInt32LE(e + 4);
        const valueAt = e + (big ? 12 : 8);
        const size = (TYPE_BYTES[type] ?? 1) * count;
        // Inline when it fits in the entry; otherwise the entry holds an offset.
        const at = size <= (big ? 8 : 4) ? valueAt : big ? Number(buf.readBigUInt64LE(valueAt)) : buf.readUInt32LE(valueAt);
        tags.set(buf.readUInt16LE(e), { type, count, at });
    }

    const read = async (tag: number): Promise<number[]> => {
        const t = tags.get(tag);
        if (!t) throw new Error(`cog: tag ${tag} missing`);
        const bytes = TYPE_BYTES[t.type] ?? 1;
        await ensure(t.at + t.count * bytes);
        const out: number[] = [];
        for (let i = 0; i < t.count; i++) {
            const p = t.at + i * bytes;
            out.push(bytes === 1 ? buf.readUInt8(p) : bytes === 2 ? buf.readUInt16LE(p) : bytes === 4 ? buf.readUInt32LE(p) : Number(buf.readBigUInt64LE(p)));
        }
        return out;
    };
    const one = async (tag: number, fallback?: number) => (tags.has(tag) ? (await read(tag))[0]! : fallback);

    const bits = await one(258);
    const format = await one(339, 1);
    if (!((bits === 8 || bits === 16) && format === 1) && !(bits === 32 && format === 3)) {
        throw new Error(`cog: ${bits}-bit samples of format ${format} are not read`);
    }
    if ((await one(277, 1)) !== 1) throw new Error('cog: expected one band');
    if ((await one(259)) !== 8) throw new Error('cog: expected deflate compression');
    if (!tags.has(322) || !tags.has(323)) throw new Error('cog: not tiled');
    return {
        width: (await one(256))!,
        height: (await one(257))!,
        tileW: (await one(322))!,
        tileH: (await one(323))!,
        bits,
        predictor: (await one(317, 1))!,
        offsets: await read(324),
        counts: await read(325),
    };
}

/**
 * Pixels [col0, col1) × [row0, row1) of the full-resolution image. Only the
 * tiles the window touches are fetched.
 */
export async function readCogWindow(url: string, w: PixelWindow, fetchRange: RangeFetch): Promise<TiffWindow> {
    const width = w.col1 - w.col0;
    const height = w.row1 - w.row0;
    if (width <= 0 || height <= 0) throw new Error('cog: empty window');
    if (width * height > COG_MAX_WINDOW_PX) throw new Error(`cog: a ${width}×${height} window is larger than one field needs`);

    const L = await readLayout(url, fetchRange);
    const out = L.bits === 32 ? new Float32Array(width * height) : L.bits === 16 ? new Uint16Array(width * height) : new Uint8Array(width * height);
    const across = Math.ceil(L.width / L.tileW);
    const bytesPer = L.bits / 8;

    const tc0 = Math.max(0, Math.floor(w.col0 / L.tileW));
    const tc1 = Math.min(across - 1, Math.floor((w.col1 - 1) / L.tileW));
    const tr0 = Math.max(0, Math.floor(w.row0 / L.tileH));
    const tr1 = Math.min(Math.ceil(L.height / L.tileH) - 1, Math.floor((w.row1 - 1) / L.tileH));

    for (let tr = tr0; tr <= tr1; tr++) {
        for (let tc = tc0; tc <= tc1; tc++) {
            const index = tr * across + tc;
            const count = L.counts[index]!;
            if (!count) continue; // a sparse (empty) tile reads as 0
            const raw = inflateSync(await fetchRange(url, L.offsets[index]!, L.offsets[index]! + count - 1));
            if (raw.length !== L.tileW * L.tileH * bytesPer) throw new Error(`cog: tile ${index} inflated to ${raw.length} bytes`);
            const tile = L.bits === 32
                ? L.predictor === 3
                    ? undoFloatPredictor(raw, L.tileW, L.tileH)
                    // Copied to an aligned buffer: an inflated Buffer may start at any byte.
                    : new Float32Array(new Uint8Array(raw).buffer)
                : L.bits === 16
                    ? new Uint16Array(raw.buffer, raw.byteOffset, L.tileW * L.tileH)
                    : new Uint8Array(raw.buffer, raw.byteOffset, L.tileW * L.tileH);
            if (L.predictor === 2 && L.bits !== 32) {
                const mask = L.bits === 16 ? 0xffff : 0xff;
                const ints = tile as Uint8Array | Uint16Array;
                for (let r = 0; r < L.tileH; r++) {
                    for (let c = 1; c < L.tileW; c++) {
                        const i = r * L.tileW + c;
                        ints[i] = (ints[i]! + ints[i - 1]!) & mask;
                    }
                }
            }
            const x0 = tc * L.tileW;
            const y0 = tr * L.tileH;
            for (let r = Math.max(w.row0, y0); r < Math.min(w.row1, y0 + L.tileH); r++) {
                for (let c = Math.max(w.col0, x0); c < Math.min(w.col1, x0 + L.tileW); c++) {
                    out[(r - w.row0) * width + (c - w.col0)] = tile[(r - y0) * L.tileW + (c - x0)]!;
                }
            }
        }
    }
    return { width, height, bits: L.bits, data: out };
}
