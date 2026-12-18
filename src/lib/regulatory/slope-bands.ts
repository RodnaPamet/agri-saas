/**
 * A parcel's slope, read against both orders' bands (roadmap step 3, #3521).
 *
 * ДЗЕС writes PERCENT (up to 5%, up to 10%, over 10%); the nitrate programme
 * writes DEGREES (under 3°, 3–6°, 6–12°, over 12°). The SQL counts pixels in
 * six classes split at every threshold either uses, so one measurement yields
 * both schemes exactly:
 *
 *   cls 1  [0°, 2.862°)    ≤5%      <3°
 *   cls 2  [2.862°, 3°)    5–10%    <3°
 *   cls 3  [3°, 5.711°)    5–10%    3–6°
 *   cls 4  [5.711°, 6°)    >10%     3–6°
 *   cls 5  [6°, 12°]       >10%     6–12°
 *   cls 6  (12°, 90°]      >10%     >12°
 */
import { degToPct } from './bg-land-rules';

export interface SlopeClasses {
    /** Pixel count per class 1–6. */
    [cls: number]: number;
}

export interface SlopeBands {
    /** Shares of the parcel, 0–1, by the nitrate programme's degrees. */
    degrees: { under3: number; from3to6: number; from6to12: number; over12: number };
    /** Shares of the parcel, 0–1, by ДЗЕС's percent. */
    percent: { upTo5: number; from5to10: number; over10: number };
}

const share = (n: number, total: number) => (total > 0 ? Math.round((n / total) * 1000) / 1000 : 0);

export function slopeBands(classes: SlopeClasses): SlopeBands {
    const c = (k: number) => classes[k] ?? 0;
    const total = c(1) + c(2) + c(3) + c(4) + c(5) + c(6);
    return {
        degrees: {
            under3: share(c(1) + c(2), total),
            from3to6: share(c(3) + c(4), total),
            from6to12: share(c(5), total),
            over12: share(c(6), total),
        },
        percent: {
            upTo5: share(c(1), total),
            from5to10: share(c(2) + c(3), total),
            over10: share(c(4) + c(5) + c(6), total),
        },
    };
}

/**
 * Too few pixels to call a parcel's slope with any confidence: at ~26 m a
 * pixel is ~0.07 ha, so under this a parcel is a handful of cells and one
 * tree line on its edge can move the answer.
 */
export const SLOPE_MIN_PIXELS = 12;

export function slopePercent(deg: number): number {
    return Math.round(degToPct(deg) * 10) / 10;
}
