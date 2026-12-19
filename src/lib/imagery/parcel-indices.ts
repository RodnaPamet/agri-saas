/**
 * NDVI and NDMI over one parcel, pass by pass and as a composite, from our
 * own Sentinel-2 L2A pipeline (#3585; owner 2026-12-18: everything that
 * reaches farmers leaves Earth Engine, which is registered non-commercially).
 *
 * The same readings «Риск» used to ask Earth Engine for, computed here:
 *
 * - **a pass** is one acquisition date, kept when at least
 *   `MIN_PARCEL_CLEAR_SHARE` of the PARCEL is clear in the scene
 *   classification (SCL 4–7) — cloud judged over the field, not the granule
 *   (#2837). The tile-level `eo:cloud_cover` pre-filter stays at 90.
 * - **the composite** is the per-pixel median of a window's kept passes; its
 *   mean, percentiles and the share below a threshold describe the field.
 * - **zones** are the nine cells of the parcel's WGS84 bounding box, each
 *   with the composite's mean and its clear-pixel count.
 *
 * Everything is computed on the 20 m grid of SCL and B11: B04 and B08 (10 m)
 * are averaged 2×2 into it, so pixel counts mean what Earth Engine's
 * `scale: 20` reductions meant. A pixel belongs to the parcel when its centre
 * lies inside the outline (in the scene's UTM), and to a zone when its centre
 * lies inside that cell — the cells come from PostGIS already reprojected, so
 * there is no projection maths here.
 */
import { readCogWindow, type RangeFetch } from './cog-window';
import { pixelWindow, type Sentinel2Scene } from './sentinel2';

/**
 * What changes which passes exist, stored next to the readings so a change
 * re-reads history instead of mixing (see the watermark in `parcel-risk.ts`).
 * 1 and 2 were Earth Engine's; 3 is this pipeline.
 */
export const SCENE_SELECTION_VERSION = 3;
/** A pass counts when at least this share of the parcel is clear. */
export const MIN_PARCEL_CLEAR_SHARE = 0.5;
/** Granule-level `eo:cloud_cover` ceiling before the per-parcel check. */
export const TILE_CLOUD_MAX = 90;
/** Scenes read at once. Each costs a handful of range requests. */
const CONCURRENCY = 4;

const CLEAR_SCL = new Set([4, 5, 6, 7]);

export const ZONE_CODES = ['NW', 'N', 'NE', 'W', 'C', 'E', 'SW', 'S', 'SE'] as const;
export type ZoneCode = (typeof ZONE_CODES)[number];

type Ring = Array<[number, number]>;

/** One parcel in one UTM zone, as PostGIS hands it over. */
export interface ParcelFootprint {
    epsg: number;
    /** Polygons, each a list of rings (outer first), in the zone's metres. */
    polygons: Ring[][];
    /** The nine cells of the WGS84 bounding box, in `ZONE_CODES` order, in the zone's metres. */
    cells: Ring[];
}

/** The parcel's WGS84 bounding box, for the scene search and the cell boxes. */
export interface WgsBox {
    west: number;
    south: number;
    east: number;
    north: number;
}

export interface WithinFieldStats {
    ndviP10: number | null;
    ndviP50: number | null;
    ndviP90: number | null;
    belowThresholdShare: number | null;
    threshold: number;
    coverage: number | null;
}

export interface FieldIndexMeans {
    ndvi: number | null;
    ndmi: number | null;
    /** The newest kept pass's date — label with THIS, not the window's end. */
    acquiredDate: string | null;
    withinField: WithinFieldStats | null;
}

export interface ZoneMean {
    zone: ZoneCode;
    ndvi: number | null;
    clearPixels: number;
    /** The CELL's WGS84 box `[west, south, east, north]`, not the parcel's shape inside it. */
    bounds: [number, number, number, number];
}

export interface IndexPass {
    date: string;
    ndvi: number | null;
    ndmi: number | null;
}

/**
 * The UTM zone a field belongs to, by the longitude of its box's centre.
 * Near a zone edge the same acquisition arrives twice — once per zone's
 * MGRS tile (measured near Pleven: 35TLJ and 34TGP for the same days) — and
 * passes on two grids cannot be stacked, so reading both splits the window's
 * passes between two composites. Sentinel-2's tiles for a zone cover all of
 * it, so the field's own zone alone sees every pass.
 */
export function naturalZoneEpsg(box: WgsBox): number {
    const lon = (box.west + box.east) / 2;
    return 32600 + Math.floor((lon + 180) / 6) + 1;
}

/** Scenes in the field's own zone when it has a footprint there; else all. */
export function inNaturalZone<T extends { epsg: number }>(scenes: T[], footprints: ParcelFootprint[], box: WgsBox): T[] {
    const zone = naturalZoneEpsg(box);
    if (!footprints.some((f) => f.epsg === zone)) return scenes;
    const own = scenes.filter((s) => s.epsg === zone);
    return own.length > 0 ? own : scenes;
}

export interface ParcelImageryDeps {
    searchScenes: (box: WgsBox, from: string, to: string) => Promise<Sentinel2Scene[]>;
    fetchRange: RangeFetch;
}

// ── Geometry on the pixel grid ──────────────────────────────────────────────

function inRings(x: number, y: number, rings: Ring[]): boolean {
    // Even-odd over every ring: a hole flips the answer back.
    let inside = false;
    for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const [xi, yi] = ring[i]!;
            const [xj, yj] = ring[j]!;
            if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
        }
    }
    return inside;
}

/** The 20 m pixels under a parcel: which are inside it, and which zone each is in. */
export interface ParcelGrid {
    /** The SCL (20 m) pixel window. */
    window: { col0: number; row0: number; col1: number; row1: number };
    width: number;
    height: number;
    /** 1 where the pixel's centre is inside the parcel. */
    inside: Uint8Array;
    insideCount: number;
    /** `ZONE_CODES` index of the pixel's cell, −1 outside the parcel. */
    zone: Int8Array;
}

export function parcelGrid(transform20: number[], fp: ParcelFootprint): ParcelGrid {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const poly of fp.polygons) for (const ring of poly) for (const [x, y] of ring) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
    }
    const window = pixelWindow(transform20, { minX, minY, maxX, maxY });
    const [size, , x0, , neg, y0] = transform20 as [number, number, number, number, number, number];
    const width = window.col1 - window.col0;
    const height = window.row1 - window.row0;
    const inside = new Uint8Array(width * height);
    const zone = new Int8Array(width * height).fill(-1);
    let insideCount = 0;
    for (let r = 0; r < height; r++) {
        const y = y0 + (window.row0 + r + 0.5) * neg;
        for (let c = 0; c < width; c++) {
            const x = x0 + (window.col0 + c + 0.5) * size;
            if (!fp.polygons.some((poly) => inRings(x, y, poly))) continue;
            const i = r * width + c;
            inside[i] = 1;
            insideCount++;
            zone[i] = fp.cells.findIndex((cell) => inRings(x, y, [cell]));
        }
    }
    return { window, width, height, inside, insideCount, zone };
}

// ── One pass ───────────────────────────────────────────────────────────────

export interface PassPixels {
    date: string;
    clearShare: number;
    /** The grid the pixels are on; passes stack pixel by pixel only on the same one. */
    grid: ParcelGrid;
    gridKey: string;
    /** Per 20 m pixel; NaN outside the parcel, under cloud, or without data. */
    ndvi: Float32Array;
    ndmi: Float32Array;
}

/** SCL over the grid, and the share of the parcel that is clear. */
async function readClear(scene: Sentinel2Scene, grid: ParcelGrid, fetchRange: RangeFetch) {
    const scl = await readCogWindow(scene.scl, grid.window, fetchRange);
    let clear = 0;
    for (let i = 0; i < grid.inside.length; i++) if (grid.inside[i] && CLEAR_SCL.has(scl.data[i]!)) clear++;
    return { scl: scl.data, share: grid.insideCount ? clear / grid.insideCount : 0 };
}

async function readBands(
    scene: Sentinel2Scene,
    grid: ParcelGrid,
    scl: ArrayLike<number>,
    fetchRange: RangeFetch,
): Promise<{ ndvi: Float32Array; ndmi: Float32Array }> {
    const w10 = { col0: grid.window.col0 * 2, row0: grid.window.row0 * 2, col1: grid.window.col1 * 2, row1: grid.window.row1 * 2 };
    const [red, nir, swir] = await Promise.all([
        readCogWindow(scene.red, w10, fetchRange),
        readCogWindow(scene.nir, w10, fetchRange),
        scene.swir16 ? readCogWindow(scene.swir16, grid.window, fetchRange) : Promise.resolve(null),
    ]);
    const w10width = grid.width * 2;
    const ndvi = new Float32Array(grid.inside.length).fill(Number.NaN);
    const ndmi = new Float32Array(grid.inside.length).fill(Number.NaN);
    for (let r = 0; r < grid.height; r++) {
        for (let c = 0; c < grid.width; c++) {
            const i = r * grid.width + c;
            if (!grid.inside[i] || !CLEAR_SCL.has(scl[i]!)) continue;
            // The 2×2 block of 10 m pixels under this 20 m one.
            let R = 0, N = 0, n = 0;
            for (let dr = 0; dr < 2; dr++) for (let dc = 0; dc < 2; dc++) {
                const k = (r * 2 + dr) * w10width + (c * 2 + dc);
                const rv = red.data[k]!;
                const nv = nir.data[k]!;
                if (rv === 0 || nv === 0) continue; // no data
                R += rv - scene.dnOffset;
                N += nv - scene.dnOffset;
                n++;
            }
            if (n === 0) continue;
            R /= n;
            N /= n;
            if (R + N > 0) ndvi[i] = (N - R) / (N + R);
            if (swir) {
                const sv = swir.data[i]!;
                const S = sv - scene.dnOffset;
                if (sv !== 0 && N + S > 0) ndmi[i] = (N - S) / (N + S);
            }
        }
    }
    return { ndvi, ndmi };
}

async function inBatches<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += size) {
        out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
    }
    return out;
}

/**
 * Every kept pass over the parcel in `[from, to]`, newest first, with its
 * pixels. One pass per DATE: where the parcel lies in two granules' overlap,
 * the clearer one is kept. The SCL decides before any band is read.
 */
export async function parcelPasses(
    footprints: ParcelFootprint[],
    box: WgsBox,
    from: string,
    to: string,
    deps: ParcelImageryDeps,
): Promise<PassPixels[]> {
    const byEpsg = new Map(footprints.map((f) => [f.epsg, f]));
    const scenes = inNaturalZone(
        (await deps.searchScenes(box, from, to)).filter((s) => byEpsg.has(s.epsg) && s.cloudCover < TILE_CLOUD_MAX),
        footprints,
        box,
    );
    const grids = new Map<string, ParcelGrid>();
    const gridFor = (s: Sentinel2Scene) => {
        const key = `${s.epsg}:${s.transform20.join(',')}`;
        let g = grids.get(key);
        if (!g) {
            g = parcelGrid(s.transform20, byEpsg.get(s.epsg)!);
            grids.set(key, g);
        }
        return g;
    };
    // 10 m and 20 m grids must share their origin for the 2×2 averaging.
    const usable = scenes.filter((s) => s.transform10[2] === s.transform20[2] && s.transform10[5] === s.transform20[5]);

    const judged = await inBatches(usable, CONCURRENCY, async (scene) => {
        const grid = gridFor(scene);
        if (grid.insideCount === 0) return null;
        const { scl, share } = await readClear(scene, grid, deps.fetchRange);
        const gridKey = `${scene.epsg}:${scene.transform20.join(',')}`;
        return share >= MIN_PARCEL_CLEAR_SHARE ? { scene, grid, gridKey, scl, share } : null;
    });
    const best = new Map<string, NonNullable<(typeof judged)[number]>>();
    for (const j of judged) {
        if (!j) continue;
        const date = j.scene.datetime.slice(0, 10);
        const prev = best.get(date);
        if (!prev || j.share > prev.share) best.set(date, j);
    }
    const kept = [...best.entries()].sort(([a], [b]) => b.localeCompare(a));
    return inBatches(kept, CONCURRENCY, async ([date, j]) => ({
        date,
        clearShare: j.share,
        grid: j.grid,
        gridKey: j.gridKey,
        ...(await readBands(j.scene, j.grid, j.scl, deps.fetchRange)),
    }));
}

// ── Reductions ─────────────────────────────────────────────────────────────

const round3 = (v: number | null): number | null => (v === null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);

function mean(values: ArrayLike<number>): number | null {
    let s = 0, n = 0;
    for (let i = 0; i < values.length; i++) {
        const v = values[i]!;
        if (!Number.isNaN(v)) { s += v; n++; }
    }
    return n ? s / n : null;
}

function median(values: number[]): number {
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Linear-interpolated percentile of sorted values. */
function percentile(sorted: number[], p: number): number | null {
    if (sorted.length === 0) return null;
    const at = (p / 100) * (sorted.length - 1);
    const lo = Math.floor(at);
    const hi = Math.ceil(at);
    return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (at - lo);
}

export function passMeans(passes: PassPixels[]): IndexPass[] {
    return passes.map((p) => ({ date: p.date, ndvi: round3(mean(p.ndvi)), ndmi: round3(mean(p.ndmi)) }));
}

/** Per-pixel median over the passes; NaN where no pass saw the pixel. */
export function compositeOf(passes: PassPixels[], key: 'ndvi' | 'ndmi'): Float32Array {
    const n = passes[0]?.[key].length ?? 0;
    const out = new Float32Array(n).fill(Number.NaN);
    for (let i = 0; i < n; i++) {
        const seen: number[] = [];
        for (const p of passes) {
            const v = p[key][i]!;
            if (!Number.isNaN(v)) seen.push(v);
        }
        if (seen.length) out[i] = median(seen);
    }
    return out;
}

export function fieldMeans(
    passes: PassPixels[],
    grid: { insideCount: number },
    opts: { stressThreshold?: number } = {},
): FieldIndexMeans {
    if (passes.length === 0) return { ndvi: null, ndmi: null, acquiredDate: null, withinField: null };
    const ndvi = compositeOf(passes, 'ndvi');
    const ndmi = compositeOf(passes, 'ndmi');
    const seen = [...ndvi].filter((v) => !Number.isNaN(v)).sort((a, b) => a - b);
    const t = opts.stressThreshold;
    return {
        ndvi: round3(mean(ndvi)),
        ndmi: round3(mean(ndmi)),
        acquiredDate: passes.map((p) => p.date).sort().at(-1) ?? null,
        withinField:
            t === undefined
                ? null
                : {
                      ndviP10: round3(percentile(seen, 10)),
                      ndviP50: round3(percentile(seen, 50)),
                      ndviP90: round3(percentile(seen, 90)),
                      belowThresholdShare: seen.length ? round3(seen.filter((v) => v < t).length / seen.length) : null,
                      threshold: t,
                      coverage: grid.insideCount ? round3(seen.length / grid.insideCount) : null,
                  },
    };
}

/** The nine cells of a WGS84 box, `ZONE_CODES` order: row 0 is the north. */
export function cellBounds(box: WgsBox): Array<[number, number, number, number]> {
    const dx = (box.east - box.west) / 3;
    const dy = (box.north - box.south) / 3;
    return ZONE_CODES.map((_, i) => {
        const w = box.west + (i % 3) * dx;
        const n = box.north - Math.floor(i / 3) * dy;
        return [w, n - dy, w + dx, n] as [number, number, number, number];
    });
}

export function zoneMeans(passes: PassPixels[], grid: ParcelGrid, box: WgsBox): ZoneMean[] {
    if (passes.length === 0) return [];
    const ndvi = compositeOf(passes, 'ndvi');
    const sums = new Array<number>(9).fill(0);
    const counts = new Array<number>(9).fill(0);
    for (let i = 0; i < ndvi.length; i++) {
        const z = grid.zone[i]!;
        const v = ndvi[i]!;
        if (z < 0 || Number.isNaN(v)) continue;
        sums[z]! += v;
        counts[z]!++;
    }
    const bounds = cellBounds(box);
    return ZONE_CODES.map((zone, i) => ({
        zone,
        ndvi: counts[i] ? round3(sums[i]! / counts[i]!) : null,
        clearPixels: counts[i]!,
        bounds: bounds[i]!,
    }));
}

/**
 * The window's field reading and its zones in one read. Passes from two UTM
 * zones (a parcel on the 34/35 boundary) are on different grids and cannot be
 * stacked pixel by pixel, so the grid with more kept passes wins.
 */
export async function parcelComposite(
    footprints: ParcelFootprint[],
    box: WgsBox,
    from: string,
    to: string,
    deps: ParcelImageryDeps,
    opts: { stressThreshold?: number } = {},
): Promise<{ means: FieldIndexMeans; zones: ZoneMean[] }> {
    const passes = await parcelPasses(footprints, box, from, to, deps);
    const groups = new Map<string, PassPixels[]>();
    for (const p of passes) groups.set(p.gridKey, [...(groups.get(p.gridKey) ?? []), p]);
    const chosen = [...groups.values()].sort((a, b) => b.length - a.length)[0];
    if (!chosen) return { means: fieldMeans([], { insideCount: 0 }, opts), zones: [] };
    const grid = chosen[0]!.grid;
    return { means: fieldMeans(chosen, grid, opts), zones: zoneMeans(chosen, grid, box) };
}

/** A footprint query's row (`parcelFootprintsSql` / `locationFootprintsSql`). */
export interface FootprintRow {
    epsg: number;
    west: number;
    south: number;
    east: number;
    north: number;
    geojson: string;
    cells: Array<{ coordinates: Ring[] }>;
    /** The outline in lon/lat GeoJSON, for the Earth Engine fallback. */
    wgs84?: string;
}

/** The rows as footprints and a WGS84 box, or null for no outline. */
export function footprintsFromRows(rows: FootprintRow[]): { box: WgsBox; footprints: ParcelFootprint[]; outline: unknown } | null {
    if (rows.length === 0) return null;
    const r0 = rows[0]!;
    const box = { west: Number(r0.west), south: Number(r0.south), east: Number(r0.east), north: Number(r0.north) };
    const footprints = rows.map((r) => {
        const g = JSON.parse(r.geojson) as { type: string; coordinates: unknown };
        const polygons = (g.type === 'MultiPolygon' ? g.coordinates : [g.coordinates]) as ParcelFootprint['polygons'];
        return { epsg: Number(r.epsg), polygons, cells: r.cells.map((c) => c.coordinates[0]!) };
    });
    return { box, footprints, outline: r0.wgs84 ? (JSON.parse(r0.wgs84) as unknown) : null };
}
