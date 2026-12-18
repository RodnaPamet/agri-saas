/**
 * Canopy heights from Meta's global 1 m canopy-height map (CHM v1, CC BY 4.0,
 * Meta and World Resources Institute) — the source for туфи detection (#3575,
 * roadmap step 5; owner 2026-12-18: Meta only, no Copernicus SWF).
 *
 * The map is published as one BigTIFF per zoom-9 web-mercator quadkey:
 * 65 536 × 65 536 uint8 pixels of canopy height in metres, EPSG:3857 at
 * ~1.19 m, ONE ROW PER STRIP, deflate with horizontal-differencing predictor.
 * A tile is ~355 MB, and a field is a few hundred rows of it, so this reads
 * only the rows under a window — two small range reads for the strip index,
 * one for the strips — and decodes them with Node's own zlib.
 *
 * Why not GDAL inside Postgres (measured 2026-12-18): an out-of-database
 * raster over the whole tile is 65 535² (a raster's size is 16-bit), and
 * ST_Clip materialises all of it — a 4 GB allocation. And the database image
 * carries no CA store, so its GDAL could only fetch over plain HTTP. Here the
 * fetch is HTTPS with Node's trust store, and PostGIS gets a few hundred
 * kilobytes to polygonise.
 */
import { inflateSync } from 'node:zlib';

export const CHM_ATTRIBUTION =
    'Canopy height: Meta and World Resources Institute, Global Canopy Height Map v1 (CC BY 4.0)';

const BUCKET = 'https://dataforgood-fb-data.s3.amazonaws.com/forests/v1/alsgedi_global_v6_float';
const ZOOM = 9;
const TILE_PX = 65_536;
/** Half the web-mercator world, metres. */
const HALF_WORLD = 20_037_508.342789244;
const TILE_M = (2 * HALF_WORLD) / 2 ** ZOOM;
/** Metres per pixel in web-mercator units (~1.19; ~0.87 on the ground at 43°N). */
export const CHM_PIXEL_M = TILE_M / TILE_PX;

export interface MercatorBox {
    west: number;
    south: number;
    east: number;
    north: number;
}

/** WGS84 → web mercator, metres. */
export function toMercator(lon: number, lat: number): [number, number] {
    const x = (lon * HALF_WORLD) / 180;
    const y = Math.log(Math.tan(((90 + lat) * Math.PI) / 360)) * (HALF_WORLD / Math.PI);
    return [x, y];
}

/** The zoom-9 quadkey naming the tile that holds a point. */
export function chmTileKey(lon: number, lat: number): string {
    const [x, y] = toMercator(lon, lat);
    const tx = Math.floor((x + HALF_WORLD) / TILE_M);
    const ty = Math.floor((HALF_WORLD - y) / TILE_M);
    let key = '';
    for (let i = ZOOM; i > 0; i--) {
        const mask = 1 << (i - 1);
        key += String((tx & mask ? 1 : 0) + (ty & mask ? 2 : 0));
    }
    return key;
}

/** The tile's top-left corner, web-mercator metres. */
export function chmTileOrigin(key: string): { x: number; y: number } {
    let tx = 0;
    let ty = 0;
    for (const ch of key) {
        const d = Number(ch);
        tx = tx * 2 + (d & 1);
        ty = ty * 2 + ((d >> 1) & 1);
    }
    return { x: -HALF_WORLD + tx * TILE_M, y: HALF_WORLD - ty * TILE_M };
}

export const chmTileUrl = (key: string) => `${BUCKET}/chm/${key}.tif`;
/** Per-patch imagery dates for a tile (`acq_date` on each polygon). */
export const chmMetadataUrl = (key: string) => `${BUCKET}/metadata/${key}.geojson`;

/** Fetch bytes [start, end] inclusive. */
export type RangeFetch = (url: string, start: number, end: number) => Promise<Buffer>;

export interface ChmWindow {
    tileKey: string;
    width: number;
    height: number;
    /** Top-left corner, web-mercator metres. */
    originX: number;
    originY: number;
    pixelM: number;
    /** Heights in metres, row-major, `width × height`. */
    heights: Uint8Array;
}

interface StripIndex {
    rows: number;
    columns: number;
    predictor: number;
    offsetsAt: number;
    countsAt: number;
    /** 8 for BigTIFF LONG8, 4 for LONG. */
    entryBytes: number;
}

/** Hard ceiling on one window — a field, not a district. ~16 MPx. */
export const CHM_MAX_WINDOW_PX = 4096 * 4096;

async function readStripIndex(url: string, fetchRange: RangeFetch): Promise<StripIndex> {
    const head = await fetchRange(url, 0, 15);
    if (head.toString('latin1', 0, 2) !== 'II') throw new Error('chm: not a little-endian TIFF');
    const magic = head.readUInt16LE(2);
    if (magic !== 43) throw new Error(`chm: expected a BigTIFF, got magic ${magic}`);
    const ifdAt = Number(head.readBigUInt64LE(8));
    const countBuf = await fetchRange(url, ifdAt, ifdAt + 7);
    const n = Number(countBuf.readBigUInt64LE(0));
    if (n <= 0 || n > 64) throw new Error(`chm: implausible directory of ${n} entries`);
    const ifd = await fetchRange(url, ifdAt + 8, ifdAt + 8 + n * 20 - 1);

    const tags = new Map<number, { type: number; count: number; value: Buffer }>();
    for (let i = 0; i < n; i++) {
        const e = ifd.subarray(i * 20, i * 20 + 20);
        tags.set(e.readUInt16LE(0), { type: e.readUInt16LE(2), count: Number(e.readBigUInt64LE(4)), value: e.subarray(12, 20) });
    }
    const short = (tag: number) => {
        const t = tags.get(tag);
        if (!t) throw new Error(`chm: tag ${tag} missing`);
        return t.type === 3 ? t.value.readUInt16LE(0) : t.type === 4 ? t.value.readUInt32LE(0) : Number(t.value.readBigUInt64LE(0));
    };
    const pointer = (tag: number) => {
        const t = tags.get(tag);
        if (!t) throw new Error(`chm: tag ${tag} missing`);
        return { at: Number(t.value.readBigUInt64LE(0)), type: t.type, count: t.count };
    };

    const columns = short(256);
    const rows = short(257);
    if (short(258) !== 8 || short(277) !== 1) throw new Error('chm: expected one 8-bit band');
    if (short(259) !== 8) throw new Error('chm: expected deflate compression');
    if (short(278) !== 1) throw new Error('chm: expected one row per strip');
    const predictor = tags.has(317) ? short(317) : 1;
    const offsets = pointer(273);
    const counts = pointer(279);
    if (offsets.count !== rows || counts.count !== rows) throw new Error('chm: strip index does not match the rows');
    const entryBytes = offsets.type === 16 ? 8 : 4;
    if ((counts.type === 16 ? 8 : 4) !== entryBytes) throw new Error('chm: mixed strip index widths');
    return { rows, columns, predictor, offsetsAt: offsets.at, countsAt: counts.at, entryBytes };
}

function readEntries(buf: Buffer, entryBytes: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < buf.length; i += entryBytes) {
        out.push(entryBytes === 8 ? Number(buf.readBigUInt64LE(i)) : buf.readUInt32LE(i));
    }
    return out;
}

/**
 * Canopy heights under a web-mercator box, snapped OUTWARD to the tile's
 * pixel grid. The box must lie in one tile; the caller splits a field across
 * a tile edge (rare: tiles are ~78 km).
 */
export async function readChmWindow(key: string, box: MercatorBox, fetchRange: RangeFetch): Promise<ChmWindow> {
    const url = chmTileUrl(key);
    const origin = chmTileOrigin(key);
    const c0 = Math.max(0, Math.floor((box.west - origin.x) / CHM_PIXEL_M));
    const c1 = Math.min(TILE_PX, Math.ceil((box.east - origin.x) / CHM_PIXEL_M));
    const r0 = Math.max(0, Math.floor((origin.y - box.north) / CHM_PIXEL_M));
    const r1 = Math.min(TILE_PX, Math.ceil((origin.y - box.south) / CHM_PIXEL_M));
    const width = c1 - c0;
    const height = r1 - r0;
    if (width <= 0 || height <= 0) throw new Error('chm: the box is outside the tile');
    if (width * height > CHM_MAX_WINDOW_PX) throw new Error(`chm: a ${width}×${height} window is larger than one field needs`);

    const index = await readStripIndex(url, fetchRange);
    if (index.columns !== TILE_PX || index.rows !== TILE_PX) throw new Error('chm: unexpected tile size');
    const eb = index.entryBytes;
    const offsets = readEntries(await fetchRange(url, index.offsetsAt + r0 * eb, index.offsetsAt + r1 * eb - 1), eb);
    const counts = readEntries(await fetchRange(url, index.countsAt + r0 * eb, index.countsAt + r1 * eb - 1), eb);

    const heights = new Uint8Array(width * height);
    const contiguous = offsets.every((o, i) => i === 0 || o === offsets[i - 1]! + counts[i - 1]!);
    const first = offsets[0]!;
    const block = contiguous
        ? await fetchRange(url, first, offsets[height - 1]! + counts[height - 1]! - 1)
        : null;

    for (let row = 0; row < height; row++) {
        const strip = block
            ? block.subarray(offsets[row]! - first, offsets[row]! - first + counts[row]!)
            : await fetchRange(url, offsets[row]!, offsets[row]! + counts[row]! - 1);
        const line = inflateSync(strip);
        if (line.length !== TILE_PX) throw new Error(`chm: row ${r0 + row} inflated to ${line.length} bytes`);
        if (index.predictor === 2) {
            // Horizontal differencing: each byte is the difference from its
            // left neighbour, modulo 256. Undo it from the row's start —
            // columns left of the window still feed the running sum.
            let acc = 0;
            for (let c = 0; c < c1; c++) {
                acc = (acc + line[c]!) & 0xff;
                if (c >= c0) heights[row * width + (c - c0)] = acc;
            }
        } else {
            heights.set(line.subarray(c0, c1), row * width);
        }
    }

    return {
        tileKey: key,
        width,
        height,
        originX: origin.x + c0 * CHM_PIXEL_M,
        originY: origin.y - r0 * CHM_PIXEL_M,
        pixelM: CHM_PIXEL_M,
        heights,
    };
}

/**
 * The window as PostGIS raster WKB (hex), ready for `$1::raster`: one 8BUI
 * band, no nodata, EPSG:3857. Built by hand so a few hundred kilobytes of
 * heights need no GDAL round-trip and no array literal.
 */
export function chmWindowRasterHex(w: ChmWindow): string {
    if (w.width > 65_535 || w.height > 65_535) throw new Error('chm: raster dimensions are 16-bit');
    const header = Buffer.alloc(61);
    let o = 0;
    o = header.writeUInt8(1, o); // little-endian
    o = header.writeUInt16LE(0, o); // version
    o = header.writeUInt16LE(1, o); // bands
    o = header.writeDoubleLE(w.pixelM, o); // scaleX
    o = header.writeDoubleLE(-w.pixelM, o); // scaleY
    o = header.writeDoubleLE(w.originX, o); // ipX
    o = header.writeDoubleLE(w.originY, o); // ipY
    o = header.writeDoubleLE(0, o); // skewX
    o = header.writeDoubleLE(0, o); // skewY
    o = header.writeInt32LE(3857, o); // srid
    o = header.writeUInt16LE(w.width, o);
    header.writeUInt16LE(w.height, o);
    // Band: pixel type 4 = 8BUI, no flags; nodata (unused) as one byte.
    const band = Buffer.from([4, 0]);
    return Buffer.concat([header, band, Buffer.from(w.heights)]).toString('hex');
}
