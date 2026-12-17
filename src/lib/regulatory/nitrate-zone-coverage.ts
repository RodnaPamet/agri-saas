/**
 * Whether a parcel lies in a nitrate vulnerable zone (#3525) — the pure half:
 * given the measured areas, which of four answers to give.
 *
 * Coverage is decided from the parcel OUTLINE against the official boundary,
 * never from the municipality name: the designating order (РД-900/2024) names
 * «общини или части от тях», so two parcels in one municipality can sit on
 * opposite sides of the line.
 *
 * Four answers, and two of them are easy to get wrong:
 *
 *   - `outside` is NOT a compliance pass. ДЗЕС still applies outside a zone;
 *     this says only that the nitrate programme's zone rules do not.
 *   - `unknown` is NEVER treated as outside. No outline, a broken one, or no
 *     zone data loaded all mean "we cannot say", and a client must say so.
 *
 * ── The sliver tolerance ──
 *
 * The zone edges follow municipal boundaries drawn at national scale, and a
 * farm's outline was drawn by somebody else at field scale. Where the two meet,
 * a parcel overlaps the line by a few square metres from drawing differences
 * alone, and calling that "partly inside — review" would flood farmers whose
 * field is plainly on one side. So an overlap (or a remainder) counts as a
 * sliver when it is BOTH under `SLIVER_MAX_M2` and under `SLIVER_MAX_SHARE` of
 * the parcel. Both, so a large field cannot hide a 3-dekar corner inside 1%,
 * and a tiny garden cannot hide half itself inside 100 m². A sliver result
 * keeps its side and sets `nearBoundary`, so the overlap is still drawn.
 */

export type NitrateZoneStatus = 'inside' | 'outside' | 'partial' | 'unknown';
export type NitrateZoneUnknownReason = 'no-outline' | 'invalid-outline' | 'no-zone-data';

export const SLIVER_MAX_M2 = 100;
export const SLIVER_MAX_SHARE = 0.01;

export interface CoverageMeasurement {
    /** The parcel's area on the spheroid, m². Null or ≤0 when it has none. */
    parcelM2: number | null;
    /** The part inside the zones, m². */
    insideM2: number;
}

export interface CoverageVerdict {
    status: NitrateZoneStatus;
    unknownReason: NitrateZoneUnknownReason | null;
    /** A sliver decided the side: the overlap is worth drawing. */
    nearBoundary: boolean;
    /** Share of the parcel inside, 0–1; null when unknown. */
    insideShare: number | null;
}

function isSliver(m2: number, parcelM2: number): boolean {
    return m2 < SLIVER_MAX_M2 && m2 / parcelM2 < SLIVER_MAX_SHARE;
}

export function classifyCoverage(m: CoverageMeasurement): CoverageVerdict {
    const parcelM2 = m.parcelM2;
    if (parcelM2 === null || !Number.isFinite(parcelM2) || parcelM2 <= 0) {
        return { status: 'unknown', unknownReason: 'invalid-outline', nearBoundary: false, insideShare: null };
    }
    // Rounding in the intersection can put `inside` a hair over the parcel.
    const inside = Math.min(Math.max(m.insideM2, 0), parcelM2);
    const outside = parcelM2 - inside;
    const insideShare = inside / parcelM2;

    if (inside === 0) return { status: 'outside', unknownReason: null, nearBoundary: false, insideShare: 0 };
    if (outside === 0) return { status: 'inside', unknownReason: null, nearBoundary: false, insideShare: 1 };
    if (isSliver(inside, parcelM2)) {
        return { status: 'outside', unknownReason: null, nearBoundary: true, insideShare };
    }
    if (isSliver(outside, parcelM2)) {
        return { status: 'inside', unknownReason: null, nearBoundary: true, insideShare };
    }
    return { status: 'partial', unknownReason: null, nearBoundary: false, insideShare };
}

/** A designation past its `validUntil` still answers, but says so. */
export function designationExpired(validUntil: Date, now: Date = new Date()): boolean {
    return now.getTime() > validUntil.getTime();
}
