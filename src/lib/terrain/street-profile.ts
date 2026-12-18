/**
 * How steep a street is, anywhere in the world (#3597; owner 2026-12-18: the
 * grade ALONG the street, in % and in degrees).
 *
 * The street's line comes from OpenStreetMap; the heights from Copernicus
 * GLO-30, read straight from its cloud-optimised tiles on AWS — only the
 * window under the street, nothing stored. Points every `STEP_M` metres along
 * the line take a bilinear height from the four surrounding samples.
 *
 * GLO-30 tiles mark each sample at the pixel's CENTRE (GeoKey 1025 = 2,
 * PixelIsPoint): sample (0, 0) of tile N43_E024 is exactly 44°N 24°E. Rows are
 * 1/3600° apart; columns are 1/width°, which narrows above 50° latitude.
 *
 * GLO-30 is a SURFACE model: buildings and trees are in it. Between houses a
 * 30 m sample can sit on a roof, so a street in a town reads approximately —
 * the result says so rather than looking more exact than it is.
 */
import { readCogSize, readCogWindow, type RangeFetch } from '@/lib/imagery/cog-window';
import { demTileKey, demTileUrl } from './dem-tiles';

/** Metres between points along the street. */
export const STEP_M = 10;
/** The steepest stretch is measured over this length, so one noisy sample cannot make it. */
export const STRETCH_M = 100;

type LonLat = [number, number];

export interface ProfilePoint {
    /** Metres from the start of the line. */
    distanceM: number;
    elevationM: number;
}

export interface Grade {
    /** Rise over run, %, always positive; `uphill` says which way. */
    percent: number;
    degrees: number;
}

export interface StreetProfile {
    lengthM: number;
    startElevationM: number;
    endElevationM: number;
    /** Sum of the rises and of the falls along the line. */
    climbM: number;
    descentM: number;
    /** End against start over the whole length. */
    overall: Grade & { uphillFromStart: boolean };
    /** The steepest `STRETCH_M` (or the whole street when shorter). */
    steepest: Grade & { fromM: number; toM: number; uphillFromStart: boolean; line: LonLat[] };
    profile: ProfilePoint[];
}

const R_EARTH = 6_371_008.8;
const rad = (d: number) => (d * Math.PI) / 180;

export function haversineM(a: LonLat, b: LonLat): number {
    const dLat = rad(b[1] - a[1]);
    const dLon = rad(b[0] - a[0]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
    return 2 * R_EARTH * Math.asin(Math.sqrt(h));
}

/** Points every `step` metres along the line, the last vertex included. */
export function densify(line: LonLat[], step = STEP_M): Array<{ at: LonLat; distanceM: number }> {
    const out: Array<{ at: LonLat; distanceM: number }> = [];
    if (line.length === 0) return out;
    out.push({ at: line[0]!, distanceM: 0 });
    let walked = 0;
    let next = step;
    for (let i = 1; i < line.length; i++) {
        const a = line[i - 1]!;
        const b = line[i]!;
        const seg = haversineM(a, b);
        while (seg > 0 && next <= walked + seg) {
            const t = (next - walked) / seg;
            out.push({ at: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], distanceM: next });
            next += step;
        }
        walked += seg;
    }
    const last = line[line.length - 1]!;
    if (out[out.length - 1]!.distanceM < walked - 0.5) out.push({ at: last, distanceM: walked });
    return out;
}

export function gradeOf(rise: number, run: number): Grade {
    const percent = run > 0 ? (Math.abs(rise) / run) * 100 : 0;
    return {
        percent: Math.round(percent * 10) / 10,
        degrees: Math.round(((Math.atan(percent / 100) * 180) / Math.PI) * 10) / 10,
    };
}

/** A tile that does not exist on the bucket: open sea, or a country GLO-30 does not publish. */
export class NoElevationError extends Error {
    constructor(readonly tileKey: string) {
        super(`no GLO-30 tile ${tileKey}`);
    }
}

/**
 * Heights at the points, bilinear between the four surrounding samples. One
 * window read per tile the points fall in.
 */
export async function elevationsAt(points: LonLat[], fetchRange: RangeFetch): Promise<number[]> {
    const byTile = new Map<string, number[]>();
    points.forEach(([lon, lat], i) => {
        // A point on a tile's northern edge row belongs to the tile above; the
        // sample grid starts AT the north-west corner, so this is the floor.
        const key = demTileKey(lat, lon);
        byTile.set(key, [...(byTile.get(key) ?? []), i]);
    });
    const out = new Array<number>(points.length).fill(Number.NaN);
    for (const [key, idx] of byTile) { // guardrail-allow: n+1 — one window per tile, a street spans one or two
        const url = demTileUrl(key);
        let size: { width: number; height: number };
        try {
            size = await readCogSize(url, fetchRange);
        } catch (err) {
            if (/answered (403|404)/.test(String(err))) throw new NoElevationError(key);
            throw err;
        }
        const m = /^([NS])(\d{2})_([EW])(\d{3})$/.exec(key)!;
        const south = (m[1] === 'N' ? 1 : -1) * Number(m[2]);
        const west = (m[3] === 'E' ? 1 : -1) * Number(m[4]);
        // Fractional sample position: (0, 0) is the north-west corner itself.
        const pos = (lon: number, lat: number) => ({ c: (lon - west) * size.width, r: (south + 1 - lat) * size.height });
        let c0 = Infinity, r0 = Infinity, c1 = -Infinity, r1 = -Infinity;
        for (const i of idx) {
            const p = pos(points[i]![0], points[i]![1]);
            c0 = Math.min(c0, Math.floor(p.c));
            r0 = Math.min(r0, Math.floor(p.r));
            c1 = Math.max(c1, Math.floor(p.c) + 1);
            r1 = Math.max(r1, Math.floor(p.r) + 1);
        }
        // The last row/column of a tile has its neighbour in the next tile;
        // clamping repeats the edge sample, which is 30 m of error at worst.
        const win = {
            col0: Math.max(0, c0),
            row0: Math.max(0, r0),
            col1: Math.min(size.width, c1 + 1),
            row1: Math.min(size.height, r1 + 1),
        };
        const w = await readCogWindow(url, win, fetchRange);
        const at = (r: number, c: number) => {
            const rr = Math.min(Math.max(r, win.row0), win.row1 - 1) - win.row0;
            const cc = Math.min(Math.max(c, win.col0), win.col1 - 1) - win.col0;
            return w.data[rr * w.width + cc]!;
        };
        for (const i of idx) {
            const p = pos(points[i]![0], points[i]![1]);
            const r = Math.floor(p.r), c = Math.floor(p.c);
            const fr = p.r - r, fc = p.c - c;
            out[i] = at(r, c) * (1 - fr) * (1 - fc) + at(r, c + 1) * (1 - fr) * fc + at(r + 1, c) * fr * (1 - fc) + at(r + 1, c + 1) * fr * fc;
        }
    }
    return out;
}

/** The grade of a line from its densified heights. */
export function profileFromHeights(points: Array<{ distanceM: number; at?: LonLat }>, heights: number[]): StreetProfile {
    const profile = points.map((p, i) => ({ distanceM: Math.round(p.distanceM * 10) / 10, elevationM: Math.round(heights[i]! * 10) / 10 }));
    const lengthM = points[points.length - 1]!.distanceM;
    let climb = 0, descent = 0;
    for (let i = 1; i < heights.length; i++) {
        const d = heights[i]! - heights[i - 1]!;
        if (d > 0) climb += d;
        else descent -= d;
    }
    const rise = heights[heights.length - 1]! - heights[0]!;

    // The steepest STRETCH_M: for each start, the first point at least that
    // far along. A street shorter than that is one stretch.
    let best = { percent: -1, from: 0, to: points.length - 1 };
    let j = 0;
    for (let i = 0; i < points.length; i++) {
        while (j < points.length && points[j]!.distanceM - points[i]!.distanceM < STRETCH_M) j++;
        if (j >= points.length) break;
        const run = points[j]!.distanceM - points[i]!.distanceM;
        const pct = (Math.abs(heights[j]! - heights[i]!) / run) * 100;
        if (pct > best.percent) best = { percent: pct, from: i, to: j };
    }
    const sRise = heights[best.to]! - heights[best.from]!;
    const sRun = points[best.to]!.distanceM - points[best.from]!.distanceM;

    return {
        lengthM: Math.round(lengthM),
        startElevationM: Math.round(heights[0]!),
        endElevationM: Math.round(heights[heights.length - 1]!),
        climbM: Math.round(climb),
        descentM: Math.round(descent),
        overall: { ...gradeOf(rise, lengthM), uphillFromStart: rise >= 0 },
        steepest: {
            ...gradeOf(sRise, sRun),
            fromM: Math.round(points[best.from]!.distanceM),
            toM: Math.round(points[best.to]!.distanceM),
            uphillFromStart: sRise >= 0,
            // The stretch itself, to draw over the street.
            line: points.slice(best.from, best.to + 1).flatMap((p) => (p.at ? [p.at] : [])),
        },
        profile,
    };
}

/** The whole read: densify, look the heights up, grade. */
export async function streetProfile(line: LonLat[], fetchRange: RangeFetch): Promise<StreetProfile> {
    const points = densify(line);
    if (points.length < 2) throw new Error('street-profile: a line needs two points');
    const heights = await elevationsAt(points.map((p) => p.at), fetchRange);
    return profileFromHeights(points, heights);
}
