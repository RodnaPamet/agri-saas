/**
 * Sentinel-2 L2A over one field, from the public archive on AWS (#3582,
 * roadmap step 6; owner 2026-12-18: our own pipeline, not Earth Engine).
 *
 * Scenes are found through Element84's Earth Search STAC API and read as
 * cloud-optimised GeoTIFF windows (`readCogWindow`): red (B04) and NIR (B08)
 * at 10 m, the scene classification (SCL) at 20 m for the cloud mask.
 *
 * ## The offset, measured
 *
 * From processing baseline 04.00 the L2A product carries a BOA offset of
 * −1000. Earth Search's items say `earthsearch:boa_offset_applied: true` —
 * the offset is ALREADY taken out of the pixels — while `raster:bands` still
 * lists `offset: -0.1`. Measured on S2A_35TLJ_20250728 over 15655-19: red
 * 546–704 and NIR 3008–3840, a July field at NDVI ≈ 0.68 as stored, and red
 * would be negative with the offset applied again. So the offset is applied
 * only where the item says it was NOT.
 */
import { readCogWindow, type RangeFetch } from './cog-window';

export const STAC_SEARCH_URL = 'https://earth-search.aws.element84.com/v1/search';
export const SENTINEL2_ATTRIBUTION = 'Contains modified Copernicus Sentinel data';

/** SCL classes that are ground we can read: vegetation, bare soil, water, unclassified. */
const CLEAR_SCL = new Set([4, 5, 6, 7]);

export interface Sentinel2Scene {
    id: string;
    /** ISO date-time of the acquisition. */
    datetime: string;
    cloudCover: number;
    epsg: number;
    /** `[a, b, c, d, e, f]` — pixel size and origin, per resolution. */
    transform10: number[];
    transform20: number[];
    red: string;
    nir: string;
    scl: string;
    /** B11 (SWIR 1.6 µm, 20 m), for NDMI; null when the item lacks it. */
    swir16: string | null;
    /** B02 blue, B03 green (10 m) and B05 red edge (20 m), for the map layers (#3595). */
    blue?: string | null;
    green?: string | null;
    rededge1?: string | null;
    /** DN to subtract before using the reflectance (0 or 1000). */
    dnOffset: number;
}

interface StacItem {
    id: string;
    properties: Record<string, unknown>;
    assets: Record<string, { href: string; 'proj:transform'?: number[] }>;
}

export function sceneFromItem(item: StacItem): Sentinel2Scene | null {
    const p = item.properties;
    const epsg = Number(p['proj:epsg'] ?? String(p['proj:code'] ?? '').replace('EPSG:', ''));
    const red = item.assets.red;
    const nir = item.assets.nir;
    const scl = item.assets.scl;
    if (!epsg || !red?.['proj:transform'] || !nir || !scl?.['proj:transform']) return null;
    const baseline = Number(p['s2:processing_baseline'] ?? 0);
    const applied = p['earthsearch:boa_offset_applied'] === true;
    return {
        id: item.id,
        datetime: String(p.datetime),
        cloudCover: Number(p['eo:cloud_cover'] ?? 100),
        epsg,
        transform10: red['proj:transform'],
        transform20: scl['proj:transform'],
        red: red.href,
        nir: nir.href,
        scl: scl.href,
        swir16: item.assets.swir16?.href ?? null,
        blue: item.assets.blue?.href ?? null,
        green: item.assets.green?.href ?? null,
        rededge1: item.assets.rededge1?.href ?? null,
        dnOffset: !applied && baseline >= 4 ? 1000 : 0,
    };
}

/** Scenes over a WGS84 box in a date range, least cloudy first. */
export async function searchScenes(
    box: { west: number; south: number; east: number; north: number },
    from: string,
    to: string,
    postJson: (url: string, body: unknown) => Promise<unknown>,
    opts: { maxCloud?: number; limit?: number } = {},
): Promise<Sentinel2Scene[]> {
    const body = {
        collections: ['sentinel-2-l2a'],
        bbox: [box.west, box.south, box.east, box.north],
        datetime: `${from}T00:00:00Z/${to}T23:59:59Z`,
        limit: opts.limit ?? 100,
        query: { 'eo:cloud_cover': { lt: opts.maxCloud ?? 60 } },
    };
    const res = (await postJson(STAC_SEARCH_URL, body)) as { features?: StacItem[] };
    return (res.features ?? [])
        .map(sceneFromItem)
        .filter((s): s is Sentinel2Scene => s !== null)
        .sort((a, b) => a.cloudCover - b.cloudCover);
}

export interface NdviWindow {
    sceneId: string;
    acquiredOn: string;
    epsg: number;
    /** Top-left corner and pixel size (10 m), in the scene's UTM. */
    originX: number;
    originY: number;
    pixelM: number;
    width: number;
    height: number;
    /** NDVI per pixel; NaN where cloud, shadow, snow or no data. */
    ndvi: Float32Array;
    /** Share of the window's pixels that are clear. */
    clearShare: number;
}

/** A UTM box → the 10 m pixel window that covers it, snapped outward. */
export function pixelWindow(t: number[], box: { minX: number; minY: number; maxX: number; maxY: number }) {
    const [size, , x0, , neg, y0] = t as [number, number, number, number, number, number];
    return {
        col0: Math.floor((box.minX - x0) / size),
        col1: Math.ceil((box.maxX - x0) / size),
        row0: Math.floor((y0 - box.maxY) / -neg),
        row1: Math.ceil((y0 - box.minY) / -neg),
    };
}

/** The share of a box that is clear, from the 20 m SCL alone — a cheap test before reading bands. */
export async function clearShareOver(
    scene: Sentinel2Scene,
    box: { minX: number; minY: number; maxX: number; maxY: number },
    fetchRange: RangeFetch,
): Promise<number> {
    const w = pixelWindow(scene.transform20, box);
    const scl = await readCogWindow(scene.scl, w, fetchRange);
    let clear = 0;
    for (const v of scl.data) if (CLEAR_SCL.has(v)) clear++;
    return scl.data.length ? clear / scl.data.length : 0;
}

/** NDVI over a UTM box (in the scene's EPSG), cloud-masked by SCL. */
export async function readNdvi(
    scene: Sentinel2Scene,
    box: { minX: number; minY: number; maxX: number; maxY: number },
    fetchRange: RangeFetch,
): Promise<NdviWindow> {
    const w = pixelWindow(scene.transform10, box);
    const [red, nir] = await Promise.all([readCogWindow(scene.red, w, fetchRange), readCogWindow(scene.nir, w, fetchRange)]);
    // SCL is 20 m: the 10 m window's pixel (r, c) lies in SCL pixel (r/2, c/2),
    // offset by where the windows start. Both grids share the scene origin.
    const s = { col0: Math.floor(w.col0 / 2), row0: Math.floor(w.row0 / 2), col1: Math.ceil(w.col1 / 2), row1: Math.ceil(w.row1 / 2) };
    const scl = await readCogWindow(scene.scl, s, fetchRange);
    const width = w.col1 - w.col0;
    const height = w.row1 - w.row0;
    const ndvi = new Float32Array(width * height);
    let clear = 0;
    for (let r = 0; r < height; r++) {
        for (let c = 0; c < width; c++) {
            const i = r * width + c;
            const sr = Math.floor((w.row0 + r) / 2) - s.row0;
            const sc = Math.floor((w.col0 + c) / 2) - s.col0;
            const cls = scl.data[sr * (s.col1 - s.col0) + sc]!;
            const R = red.data[i]! - scene.dnOffset;
            const N = nir.data[i]! - scene.dnOffset;
            if (!CLEAR_SCL.has(cls) || red.data[i] === 0 || nir.data[i] === 0 || R + N <= 0) {
                ndvi[i] = Number.NaN;
                continue;
            }
            ndvi[i] = (N - R) / (N + R);
            clear++;
        }
    }
    const [size, , x0, , neg, y0] = scene.transform10 as [number, number, number, number, number, number];
    return {
        sceneId: scene.id,
        acquiredOn: scene.datetime.slice(0, 10),
        epsg: scene.epsg,
        originX: x0 + w.col0 * size,
        originY: y0 + w.row0 * neg,
        pixelM: size,
        width,
        height,
        ndvi,
        clearShare: ndvi.length ? clear / ndvi.length : 0,
    };
}

/** NDVI as PostGIS raster WKB (hex): one 32-bit float band, nodata −2 for masked pixels. */
export function ndviRasterHex(w: NdviWindow): string {
    const header = Buffer.alloc(61);
    let o = header.writeUInt8(1, 0);
    o = header.writeUInt16LE(0, o);
    o = header.writeUInt16LE(1, o);
    o = header.writeDoubleLE(w.pixelM, o);
    o = header.writeDoubleLE(-w.pixelM, o);
    o = header.writeDoubleLE(w.originX, o);
    o = header.writeDoubleLE(w.originY, o);
    o = header.writeDoubleLE(0, o);
    o = header.writeDoubleLE(0, o);
    o = header.writeInt32LE(w.epsg, o);
    o = header.writeUInt16LE(w.width, o);
    header.writeUInt16LE(w.height, o);
    // Band: pixel type 10 = 32BF, flag 0x40 = has nodata; nodata −2 (NDVI lies in −1…1).
    const band = Buffer.alloc(1 + 4);
    band.writeUInt8(10 | 0x40, 0);
    band.writeFloatLE(-2, 1);
    const px = Buffer.alloc(w.ndvi.length * 4);
    w.ndvi.forEach((v, i) => px.writeFloatLE(Number.isNaN(v) ? -2 : v, i * 4));
    return Buffer.concat([header, band, px]).toString('hex');
}
