/**
 * One 256 × 256 map tile of a block's index composite, as PNG (#3595): web
 * Mercator tile → each pixel's centre in lon/lat → the composite's UTM zone →
 * the 10 m sample it falls in → the index's colour ramp (`INDEX_RECIPES`).
 * Outside the fields the tile is transparent, so the base map shows through,
 * as Earth Engine's clipped tiles did.
 */
import sharp from 'sharp';
import { INDEX_RECIPES } from '@/lib/agro/index-recipes';
import type { IndexComposite } from './index-composite';

const TILE = 256;

/**
 * WGS84 lon/lat → UTM metres in `zone` (north), the Krüger series to the
 * third order: millimetres across a zone, far below a 10 m pixel.
 */
export function utmFromLonLat(lon: number, lat: number, zone: number): [number, number] {
    const a = 6_378_137, f = 1 / 298.257223563, k0 = 0.9996;
    const n = f / (2 - f);
    const A = (a / (1 + n)) * (1 + n ** 2 / 4 + n ** 4 / 64);
    const al = [n / 2 - (2 / 3) * n ** 2 + (5 / 16) * n ** 3, (13 / 48) * n ** 2 - (3 / 5) * n ** 3, (61 / 240) * n ** 3];
    const lon0 = ((zone - 1) * 6 - 180 + 3) * (Math.PI / 180);
    const phi = lat * (Math.PI / 180), lam = lon * (Math.PI / 180) - lon0;
    const e = Math.sqrt(f * (2 - f));
    const t = Math.sinh(Math.atanh(Math.sin(phi)) - e * Math.atanh(e * Math.sin(phi)));
    const xi = Math.atan2(t, Math.cos(lam));
    const eta = Math.atanh(Math.sin(lam) / Math.sqrt(1 + t * t));
    let x = eta, y = xi;
    for (let j = 1; j <= 3; j++) {
        x += al[j - 1]! * Math.cos(2 * j * xi) * Math.sinh(2 * j * eta);
        y += al[j - 1]! * Math.sin(2 * j * xi) * Math.cosh(2 * j * eta);
    }
    return [500_000 + k0 * A * x, k0 * A * y];
}

/** The tile's WGS84 box `[west, south, east, north]`. */
export function tileBox(z: number, x: number, y: number): [number, number, number, number] {
    const n = 2 ** z;
    const lon = (px: number) => (px / n) * 360 - 180;
    const lat = (py: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * py) / n))) * 180) / Math.PI;
    return [lon(x), lat(y + 1), lon(x + 1), lat(y)];
}

const hexRgb = (h: string): [number, number, number] => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];

/** The colour for `v` on the index's ramp, clamped to its window. */
export function rampColour(index: IndexComposite['index'], v: number): [number, number, number] {
    const r = INDEX_RECIPES[index];
    const stops = r.palette.map(hexRgb);
    const t = Math.max(0, Math.min(1, (v - r.min) / (r.max - r.min))) * (stops.length - 1);
    const i = Math.min(stops.length - 2, Math.floor(t));
    const f = t - i;
    const a = stops[i]!, b = stops[i + 1]!;
    return [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
}

/** RGBA pixels of the tile; null when it misses the fields entirely. */
export function tilePixels(c: IndexComposite, z: number, x: number, y: number): Buffer | null {
    const [w, s, e, nth] = tileBox(z, x, y);
    if (e < c.box.west || w > c.box.east || nth < c.box.south || s > c.box.north) return null;
    const zone = c.epsg - 32600;
    const out = Buffer.alloc(TILE * TILE * 4);
    const n = 2 ** z;
    let any = false;
    for (let py = 0; py < TILE; py++) {
        const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + (py + 0.5) / TILE)) / n))) * 180) / Math.PI;
        for (let px = 0; px < TILE; px++) {
            const lon = ((x + (px + 0.5) / TILE) / n) * 360 - 180;
            const [ux, uy] = utmFromLonLat(lon, lat, zone);
            const col = Math.floor((ux - c.originX) / c.pixelM);
            const row = Math.floor((c.originY - uy) / c.pixelM);
            if (col < 0 || row < 0 || col >= c.width || row >= c.height) continue;
            const v = c.values[row * c.width + col]!;
            if (Number.isNaN(v)) continue;
            const [r, g, b] = rampColour(c.index, v);
            const o = (py * TILE + px) * 4;
            out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255;
            any = true;
        }
    }
    return any ? out : null;
}

/** The tile as PNG, or null when there is nothing on it. */
export async function renderIndexTile(c: IndexComposite, z: number, x: number, y: number): Promise<Buffer | null> {
    const pixels = tilePixels(c, z, x, y);
    if (!pixels) return null;
    return sharp(pixels, { raw: { width: TILE, height: TILE, channels: 4 } }).png({ compressionLevel: 6 }).toBuffer();
}
