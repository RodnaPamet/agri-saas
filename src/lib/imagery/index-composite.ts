/**
 * A block's vegetation-index composite at 10 m, for the map layers (#3595;
 * owner 2026-12-18; Earth Engine is the fallback when it fails, owner
 * 2026-12-19 — `imagery-fallback.ts`).
 *
 * The same rules as «Риск» (`parcel-indices.ts`) — cloud judged over the
 * fields (SCL 4–7, at least half clear), one pass per date, the per-pixel
 * median — but on the 10 m grid, because a map layer is looked at up close,
 * and for any of the five indices: NDVI, NDMI, NDRE, GNDVI, EVI, with the
 * bands, windows and colour ramps of `INDEX_RECIPES`. A 20 m band (B05, B11,
 * SCL) is read at its own resolution and each 10 m pixel takes the sample it
 * falls in.
 *
 * Stored QUANTISED (one byte a pixel, 0 = nothing) so a block's layer is a
 * few tens of kilobytes in Redis rather than a float per pixel.
 */
import { readCogWindow, type RangeFetch } from './cog-window';
import type { Sentinel2Scene } from './sentinel2';
import { MIN_PARCEL_CLEAR_SHARE, TILE_CLOUD_MAX, inNaturalZone, parcelGrid, type ParcelFootprint, type ParcelGrid, type WgsBox } from './parcel-indices';
import type { VegetationIndex } from '@/lib/agro/vegetation-indices';

const CLEAR_SCL = new Set([4, 5, 6, 7]);
const CONCURRENCY = 4;

export interface IndexComposite {
    index: VegetationIndex;
    epsg: number;
    /** Top-left corner of the grid, in the zone's metres. */
    originX: number;
    originY: number;
    pixelM: number;
    width: number;
    height: number;
    /** Per pixel; NaN outside the fields or never seen clear. */
    values: Float32Array;
    /** The fields' WGS84 box, to skip tiles that miss them. */
    box: WgsBox;
    acquiredDate: string | null;
    passes: number;
}

type Band = 'blue' | 'green' | 'red' | 'rededge1' | 'nir' | 'swir16';
const TWENTY_M: ReadonlySet<Band> = new Set(['rededge1', 'swir16']);

/** What each index reads, and how. Reflectance is DN / 10 000 for EVI. */
export const INDEX_BANDS: Record<VegetationIndex, { bands: Band[]; value: (b: Record<Band, number>) => number }> = {
    ndvi: { bands: ['nir', 'red'], value: (b) => (b.nir - b.red) / (b.nir + b.red) },
    ndmi: { bands: ['nir', 'swir16'], value: (b) => (b.nir - b.swir16) / (b.nir + b.swir16) },
    ndre: { bands: ['nir', 'rededge1'], value: (b) => (b.nir - b.rededge1) / (b.nir + b.rededge1) },
    gndvi: { bands: ['nir', 'green'], value: (b) => (b.nir - b.green) / (b.nir + b.green) },
    evi: {
        bands: ['nir', 'red', 'blue'],
        value: (b) => 2.5 * ((b.nir - b.red) / 10_000) / (b.nir / 10_000 + 6 * (b.red / 10_000) - 7.5 * (b.blue / 10_000) + 1),
    },
};

function href(scene: Sentinel2Scene, band: Band): string | null {
    switch (band) {
        case 'red': return scene.red;
        case 'nir': return scene.nir;
        case 'swir16': return scene.swir16;
        default: return scene[band] ?? null;
    }
}

function median(values: number[]): number {
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

async function inBatches<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
    return out;
}

export interface CompositeDeps {
    searchScenes: (box: WgsBox, from: string, to: string) => Promise<Sentinel2Scene[]>;
    fetchRange: RangeFetch;
}

/** The composite over `[from, to]`, or null when no pass was clear enough. */
export async function buildIndexComposite(
    index: VegetationIndex,
    footprints: ParcelFootprint[],
    box: WgsBox,
    from: string,
    to: string,
    deps: CompositeDeps,
): Promise<IndexComposite | null> {
    const recipe = INDEX_BANDS[index];
    const byEpsg = new Map(footprints.map((f) => [f.epsg, f]));
    const scenes = inNaturalZone(
        (await deps.searchScenes(box, from, to)).filter(
            (s) => byEpsg.has(s.epsg) && s.cloudCover < TILE_CLOUD_MAX && recipe.bands.every((b) => href(s, b)),
        ),
        footprints,
        box,
    );
    const grids = new Map<string, ParcelGrid>();
    const gridFor = (s: Sentinel2Scene) => {
        const key = `${s.epsg}:${s.transform10.join(',')}`;
        let g = grids.get(key);
        if (!g) grids.set(key, (g = parcelGrid(s.transform10, byEpsg.get(s.epsg)!)));
        return { key, grid: g };
    };
    /** The 20 m window that holds a 10 m one. */
    const half = (w: ParcelGrid['window']) => ({
        col0: Math.floor(w.col0 / 2), row0: Math.floor(w.row0 / 2), col1: Math.ceil(w.col1 / 2), row1: Math.ceil(w.row1 / 2),
    });
    /** The 20 m sample under 10 m pixel (r, c) of `grid`. */
    const at20 = (grid: ParcelGrid, data: ArrayLike<number>, r: number, c: number) => {
        const w = half(grid.window);
        const rr = Math.floor((grid.window.row0 + r) / 2) - w.row0;
        const cc = Math.floor((grid.window.col0 + c) / 2) - w.col0;
        return data[rr * (w.col1 - w.col0) + cc]!;
    };

    const judged = await inBatches(scenes, CONCURRENCY, async (scene) => {
        const { key, grid } = gridFor(scene);
        if (grid.insideCount === 0) return null;
        const scl = (await readCogWindow(scene.scl, half(grid.window), deps.fetchRange)).data;
        let clear = 0;
        for (let r = 0; r < grid.height; r++) for (let c = 0; c < grid.width; c++) {
            if (grid.inside[r * grid.width + c] && CLEAR_SCL.has(at20(grid, scl, r, c))) clear++;
        }
        const share = clear / grid.insideCount;
        return share >= MIN_PARCEL_CLEAR_SHARE ? { scene, key, grid, scl, share } : null;
    });
    const best = new Map<string, NonNullable<(typeof judged)[number]>>();
    for (const j of judged) {
        if (!j) continue;
        const date = j.scene.datetime.slice(0, 10);
        const prev = best.get(date);
        if (!prev || j.share > prev.share) best.set(date, j);
    }
    // Passes from two UTM zones cannot be stacked: the zone with more wins.
    const perGrid = new Map<string, Array<NonNullable<(typeof judged)[number]>>>();
    for (const j of best.values()) perGrid.set(j.key, [...(perGrid.get(j.key) ?? []), j]);
    const chosen = [...perGrid.values()].sort((a, b) => b.length - a.length)[0];
    if (!chosen) return null;
    const grid = chosen[0]!.grid;

    const passes = await inBatches(chosen, CONCURRENCY, async (j) => {
        const read: Partial<Record<Band, ArrayLike<number>>> = {};
        await Promise.all(recipe.bands.map(async (band) => {
            read[band] = (await readCogWindow(href(j.scene, band)!, TWENTY_M.has(band) ? half(grid.window) : grid.window, deps.fetchRange)).data;
        }));
        const out = new Float32Array(grid.inside.length).fill(Number.NaN);
        const sample = {} as Record<Band, number>;
        for (let r = 0; r < grid.height; r++) for (let c = 0; c < grid.width; c++) {
            const i = r * grid.width + c;
            if (!grid.inside[i] || !CLEAR_SCL.has(at20(grid, j.scl, r, c))) continue;
            let ok = true;
            for (const band of recipe.bands) {
                const dn = TWENTY_M.has(band) ? at20(grid, read[band]!, r, c) : read[band]![i]!;
                if (dn === 0) { ok = false; break; }
                sample[band] = dn - j.scene.dnOffset;
            }
            if (!ok) continue;
            const v = recipe.value(sample);
            if (Number.isFinite(v)) out[i] = v;
        }
        return { date: j.scene.datetime.slice(0, 10), values: out };
    });

    const values = new Float32Array(grid.inside.length).fill(Number.NaN);
    for (let i = 0; i < values.length; i++) {
        const seen: number[] = [];
        for (const p of passes) if (!Number.isNaN(p.values[i]!)) seen.push(p.values[i]!);
        if (seen.length) values[i] = median(seen);
    }
    const [size, , x0, , neg, y0] = chosen[0]!.scene.transform10 as [number, number, number, number, number, number];
    return {
        index,
        epsg: chosen[0]!.scene.epsg,
        originX: x0 + grid.window.col0 * size,
        originY: y0 + grid.window.row0 * neg,
        pixelM: size,
        width: grid.width,
        height: grid.height,
        values,
        box,
        acquiredDate: passes.map((p) => p.date).sort().at(-1) ?? null,
        passes: passes.length,
    };
}

// ── Storage: one byte a pixel ───────────────────────────────────────────────

/** −1…1 onto 1…255; 0 is "nothing here". Steps of ~0.008 — far finer than a colour ramp shows. */
const quantise = (v: number) => (Number.isNaN(v) ? 0 : 1 + Math.round(((Math.max(-1, Math.min(1, v)) + 1) / 2) * 254));
const dequantise = (b: number) => (b === 0 ? Number.NaN : ((b - 1) / 254) * 2 - 1);

export function serialiseComposite(c: IndexComposite): string {
    const { values, ...meta } = c;
    const bytes = Buffer.alloc(values.length);
    for (let i = 0; i < values.length; i++) bytes[i] = quantise(values[i]!);
    return JSON.stringify({ ...meta, bytes: bytes.toString('base64') });
}

export function parseComposite(text: string): IndexComposite {
    const o = JSON.parse(text) as Omit<IndexComposite, 'values'> & { bytes: string };
    const bytes = Buffer.from(o.bytes, 'base64');
    const values = new Float32Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) values[i] = dequantise(bytes[i]!);
    const { bytes: _b, ...meta } = o;
    return { ...meta, values };
}
