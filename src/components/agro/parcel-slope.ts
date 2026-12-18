/**
 * A parcel's slope (#3539) as clients show it: on the map, a label INSIDE the
 * field at the server's `labelPoint`, and behind an «i» the rest of the
 * measurement (owner, 2026-12-18). The read and its shape are shared so the map
 * label and the sheet can never show two different numbers.
 */
export interface ParcelSlopeView {
    parcelId: string;
    status: 'measured' | 'unknown';
    unknownReason: 'no-outline' | 'elevation-pending' | 'no-elevation' | null;
    meanDeg: number | null;
    medianDeg: number | null;
    p90Deg: number | null;
    meanPct: number | null;
    medianPct: number | null;
    bands: {
        degrees: { under3: number; from3to6: number; from6to12: number; over12: number };
        percent: { upTo5: number; from5to10: number; over10: number };
    } | null;
    pixels: number | null;
    pixelM: number | null;
    lowConfidence: boolean;
    attribution: string;
    labelPoint: { lon: number; lat: number } | null;
}

export const parcelSlopePath = (parcelId: string) => `/agro/parcels/${parcelId}/slope`;

/** Where and what to draw inside the field; null draws nothing rather than a guess. */
export function slopeMapLabel(s: ParcelSlopeView | null | undefined): { lon: number; lat: number; pct: number } | null {
    if (!s || s.status !== 'measured' || s.medianPct === null || !s.labelPoint) return null;
    return { lon: s.labelPoint.lon, lat: s.labelPoint.lat, pct: s.medianPct };
}

/** An area share, 0–1, as a whole percent. */
export const sharePct = (share: number) => Math.round(share * 100);
