/**
 * Does a landscape feature still look like trees (#3583, roadmap step 6)?
 *
 * Meta's canopy imagery is 2010–2020, so a confirmed hedge may have been cut
 * since. Over the last year's May–September Sentinel-2 months, trees stay
 * green when the field around them goes bare after harvest or ploughing; a
 * cleared patch goes bare WITH the field. Thresholds are this module's
 * reading of NDVI, not a legal rule, and the answer is a prompt to look —
 * «вероятно изсечен — проверете на място» — never a finding.
 */

export type SatelliteCheck = 'PRESENT' | 'CLEARED_SUSPECT' | 'TOO_SMALL' | 'NO_DATA';

export interface FeatureMonth {
    month: string;
    /** Clear pixels inside the feature that month. */
    pixels: number;
    /** All 10 m pixels inside it, cloudy or not: its size on the satellite's grid. */
    gridPixels: number;
    featureMedian: number | null;
    fieldMedian: number | null;
}

/**
 * Fewer 10 m pixels than this inside a feature cannot be judged from space:
 * on the grid the feature is too small, in one month that month is unusable.
 */
export const MIN_PIXELS = 3;
/** The field counts as bare (harvested, ploughed) below this NDVI. */
export const FIELD_BARE = 0.4;
/** A feature as low as this while the field is bare looks bare itself. */
export const FEATURE_BARE = 0.45;
/** With the field green all summer, a feature never above this looks cleared. */
export const FEATURE_GREEN = 0.5;

const median = (xs: number[]) => {
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function checkFeature(months: readonly FeatureMonth[]): { check: SatelliteCheck; months: number } {
    if (months.length === 0) return { check: 'NO_DATA', months: 0 };
    if (Math.max(...months.map((m) => m.gridPixels)) < MIN_PIXELS) return { check: 'TOO_SMALL', months: 0 };
    const usable = months.filter((m) => m.pixels >= MIN_PIXELS && m.featureMedian !== null && m.fieldMedian !== null);
    if (usable.length === 0) return { check: 'NO_DATA', months: 0 };

    const bare = usable.filter((m) => m.fieldMedian! < FIELD_BARE);
    if (bare.length > 0) {
        const cleared = median(bare.map((m) => m.featureMedian!)) < FEATURE_BARE;
        return { check: cleared ? 'CLEARED_SUSPECT' : 'PRESENT', months: usable.length };
    }
    const greenest = Math.max(...usable.map((m) => m.featureMedian!));
    return { check: greenest < FEATURE_GREEN ? 'CLEARED_SUSPECT' : 'PRESENT', months: usable.length };
}
