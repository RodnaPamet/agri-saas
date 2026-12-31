/**
 * Agronomic decision rules — PURE evaluators over weather inputs.
 *
 * Two illustrative, clean-room heuristics (derived from generic
 * agronomy / extension guidance, not any proprietary model):
 *   • spray window — is today's weather suitable for a foliar spray?
 *     (wind drift, rain wash-off, temperature range)
 *   • disease risk — does a run of warm + wet/humid days favour foliar
 *     disease (leaf-wetness × temperature pressure)?
 * No DB, no I/O — the job/usecase feeds these WeatherObservation-derived
 * inputs and turns the outputs into Notifications + Risk-register rows.
 * Thresholds are parameterised + defaulted so a tenant could later tune
 * them without touching this logic.
 */

// ─── Spray window ────────────────────────────────────────────────────

export interface SprayWeather {
    /** Max wind speed (km/h). */
    windMaxKmh?: number | null;
    /** Measured/forecast precipitation for the window (mm). */
    precipMm?: number | null;
    /** Mean temperature (°C). */
    tempMeanC?: number | null;
    /** The day's highest temperature (°C). */
    tempMaxC?: number | null;
}

/** UNKNOWN: a reading is missing and nothing that was read rules spraying out. */
export type SprayWindowStatus = 'GOOD' | 'CAUTION' | 'UNSUITABLE' | 'UNKNOWN';

export interface SprayWindowThresholds {
    /** Above this wind the farm's own sprayer may not spray ⇒ those hours are out, and the day is CAUTION. */
    windCautionKmh: number;
    /** A day that reaches this wind ⇒ UNSUITABLE as a whole. */
    windUnsuitableKmh: number;
    /** Precip at/above this ⇒ UNSUITABLE (wash-off). */
    rainUnsuitableMm: number;
    /** Mean temperature outside [min,max] ⇒ UNSUITABLE; only the day's highest above max ⇒ CAUTION. */
    tempMinC: number;
    tempMaxC: number;
}

/**
 * The wind the law allows for spraying from the ground: 2 m/s, and 5 m/s with
 * equipment that reduces drift. Above that it is banned (Наредба № 12/2023, чл. 8,
 * ал. 1, т. 1 and ал. 2, т. 2; Наредба № 13/2016, чл. 2).
 */
export const LEGAL_WIND_KMH = { anySprayer: 7.2, reducingDrift: 18 } as const;

/** Those of a farm that has not said what its sprayer does: the strict limit. */
export const DEFAULT_SPRAY_THRESHOLDS: SprayWindowThresholds = {
    windCautionKmh: LEGAL_WIND_KMH.anySprayer,
    windUnsuitableKmh: 25,
    rainUnsuitableMm: 2,
    tempMinC: 5,
    // Наредба № 12/2023, чл. 8, ал. 2, т. 1 forbids spraying above 25°C in the shade.
    tempMaxC: 25,
};

/** `reducesDrift` null: not answered, which is no permission. */
export function sprayThresholdsFor(reducesDrift: boolean | null | undefined): SprayWindowThresholds {
    return { ...DEFAULT_SPRAY_THRESHOLDS, windCautionKmh: reducesDrift === true ? LEGAL_WIND_KMH.reducingDrift : LEGAL_WIND_KMH.anySprayer };
}

/**
 * Structured, i18n-ready spray-window reason. The English `reasons[]` above
 * stay as-is for the consumers that genuinely want English — the AI prompt
 * behind «Обясни» (whose OUTPUT language is pinned separately) and the audit /
 * signal `detailsJson`. `reasonCodes[]` is the
 * parallel machine form, rendered per recipient at display time so the
 * Bulgarian app shows Bulgarian reasons.
 *
 * This list said "notifications" until #2490, and that was the defect: a
 * notification is read by a FARMER, so it belongs on the second side of the
 * split, not the first. See `@/lib/agro/reason-label`.
 */
export type SprayReasonCode =
    | 'windUnsuitable'
    | 'windCaution'
    | 'rainUnsuitable'
    | 'tempOutside'
    | 'incomplete'
    | 'withinLimits';

export interface SprayReason {
    code: SprayReasonCode;
    params: Record<string, number>;
}

export interface SprayWindowResult {
    status: SprayWindowStatus;
    /** English sentences — for AI/audit/notification consumers. */
    reasons: string[];
    /** Structured codes+params — for i18n at the UI render layer. */
    reasonCodes: SprayReason[];
}

/**
 * Classify a spray window. UNSUITABLE conditions dominate; otherwise any
 * CAUTION condition downgrades a GOOD window. A missing reading never
 * fabricates a warning, and never passes for a good one: without all four the
 * window is UNKNOWN, unless what was read already rules spraying out.
 */
export function evaluateSprayWindow(
    w: SprayWeather,
    thresholds: SprayWindowThresholds = DEFAULT_SPRAY_THRESHOLDS,
): SprayWindowResult {
    const found: { decides: boolean; text: string; reason: SprayReason }[] = [];
    let status: SprayWindowStatus = 'GOOD';

    const downgrade = (to: SprayWindowStatus) => {
        if (to === 'UNSUITABLE') status = 'UNSUITABLE';
        else if (to === 'CAUTION' && status === 'GOOD') status = 'CAUTION';
    };

    if (w.windMaxKmh != null) {
        if (w.windMaxKmh >= thresholds.windUnsuitableKmh) {
            downgrade('UNSUITABLE');
        } else if (w.windMaxKmh > thresholds.windCautionKmh) {
            downgrade('CAUTION');
        }
        const decides = w.windMaxKmh >= thresholds.windUnsuitableKmh;
        if (w.windMaxKmh > LEGAL_WIND_KMH.reducingDrift) {
            found.push({ decides, text: `Wind reaches ${w.windMaxKmh} km/h; above ${LEGAL_WIND_KMH.reducingDrift} km/h spraying is banned by law`, reason: { code: 'windUnsuitable', params: { wind: w.windMaxKmh, limit: LEGAL_WIND_KMH.reducingDrift } } });
        } else if (w.windMaxKmh > thresholds.windCautionKmh) {
            found.push({ decides, text: `Wind reaches ${w.windMaxKmh} km/h; above ${thresholds.windCautionKmh} km/h the law requires equipment that reduces drift`, reason: { code: 'windCaution', params: { wind: w.windMaxKmh, limit: thresholds.windCautionKmh } } });
        }
    }
    if (w.precipMm != null && w.precipMm >= thresholds.rainUnsuitableMm) {
        downgrade('UNSUITABLE');
        found.push({ decides: true, text: `Rain ${w.precipMm} mm risks wash-off (limit ${thresholds.rainUnsuitableMm} mm)`, reason: { code: 'rainUnsuitable', params: { rain: w.precipMm, limit: thresholds.rainUnsuitableMm } } });
    }
    if (w.tempMeanC != null) {
        if (w.tempMeanC < thresholds.tempMinC || w.tempMeanC > thresholds.tempMaxC) {
            downgrade('UNSUITABLE');
            found.push({ decides: true, text: `Temperature ${w.tempMeanC}°C outside the ${thresholds.tempMinC}–${thresholds.tempMaxC}°C window`, reason: { code: 'tempOutside', params: { temp: w.tempMeanC, min: thresholds.tempMinC, max: thresholds.tempMaxC } } });
        } else if (w.tempMaxC != null && w.tempMaxC > thresholds.tempMaxC) {
            // Fit for spraying early and late, not all day: `computeSprayWindows` has the hours.
            downgrade('CAUTION');
            found.push({ decides: false, text: `Temperature reaches ${w.tempMaxC}°C, above the ${thresholds.tempMaxC}°C limit, during the day`, reason: { code: 'tempOutside', params: { temp: w.tempMaxC, min: thresholds.tempMinC, max: thresholds.tempMaxC } } });
        }
    }

    const complete = [w.windMaxKmh, w.precipMm, w.tempMeanC, w.tempMaxC].every((v) => v != null);
    if (!complete && status !== ('UNSUITABLE' as SprayWindowStatus)) {
        return { status: 'UNKNOWN', reasons: ['The forecast for the day is incomplete'], reasonCodes: [{ code: 'incomplete', params: {} }] };
    }

    if (status === 'GOOD') {
        found.push({ decides: true, text: 'Conditions within spray limits', reason: { code: 'withinLimits', params: {} } });
    }
    // What rules the day out comes first: a push has room for one reason.
    found.sort((a, b) => Number(b.decides) - Number(a.decides));
    return { status, reasons: found.map((r) => r.text), reasonCodes: found.map((r) => r.reason) };
}

// ─── Hourly spray window ─────────────────────────────────────────────

/** One LOCATION-LOCAL hour of weather for the hourly spray-window scan. */
export interface SprayHour {
    /** Hour-of-day 0–23, location-local. */
    hour: number;
    windKmh?: number | null;
    precipMm?: number | null;
    tempC?: number | null;
}

/** A contiguous run of suitable hours. `endHour` is EXCLUSIVE (last hour + 1). */
export interface SprayWindow {
    startHour: number;
    endHour: number;
}

export interface ComputeSprayWindowsOptions {
    /**
     * Location-local current hour (0–23). Windows that have fully passed
     * (`endHour <= fromHour`) are dropped; a window in progress is clipped so
     * `startHour` is never earlier than now — the UI shows only actionable time.
     */
    fromHour?: number;
}

/** Effectively-dry threshold — below this hourly precip an hour counts as dry. */
const DRY_PRECIP_MM = 0.2;

/**
 * A single hour is SUITABLE for spraying when the wind is within the limit for
 * the farm's sprayer AND the hour is effectively dry AND the temperature sits inside the
 * spray band. A missing input is treated as unsuitable — a partial hour never
 * fabricates a spray window.
 */
function isHourSuitable(h: SprayHour, t: SprayWindowThresholds): boolean {
    return (
        h.windKmh != null && h.windKmh <= t.windCautionKmh &&
        h.precipMm != null && h.precipMm < DRY_PRECIP_MM &&
        h.tempC != null && h.tempC >= t.tempMinC && h.tempC <= t.tempMaxC
    );
}

/**
 * Reduce a day's hourly rows to the contiguous suitable time ranges. Rows are
 * sorted by hour, adjacent suitable hours merge into one window, and a gap (a
 * non-suitable hour, or a non-consecutive hour number) closes the current
 * window. With `opts.fromHour`, windows fully in the past are dropped and a
 * window in progress is clipped to start at `fromHour`.
 */
export function computeSprayWindows(
    hours: SprayHour[],
    thresholds: SprayWindowThresholds = DEFAULT_SPRAY_THRESHOLDS,
    opts: ComputeSprayWindowsOptions = {},
): SprayWindow[] {
    const sorted = [...hours].sort((a, b) => a.hour - b.hour);

    const windows: SprayWindow[] = [];
    let start: number | null = null;
    let prev: number | null = null;
    const close = () => {
        if (start !== null && prev !== null) windows.push({ startHour: start, endHour: prev + 1 });
        start = null;
        prev = null;
    };
    for (const h of sorted) {
        if (isHourSuitable(h, thresholds)) {
            if (start === null) {
                start = h.hour;
            } else if (prev !== null && h.hour !== prev + 1) {
                // Suitable, but not consecutive — close the run and open a new one.
                close();
                start = h.hour;
            }
            prev = h.hour;
        } else {
            close();
        }
    }
    close();

    const { fromHour } = opts;
    if (fromHour == null) return windows;
    // Drop fully-passed windows; clip an in-progress window to "now".
    return windows
        .filter((w) => w.endHour > fromHour)
        .map((w) => (w.startHour < fromHour ? { startHour: fromHour, endHour: w.endHour } : w));
}

/**
 * Today for one field: the verdict and the hours left. A day that is fit only for
 * a part of it, with no such part in a whole day of hours, is unsuitable: «only in
 * these hours» with no hours under it would read as a maybe.
 */
export function evaluateSprayDay(
    day: SprayWeather,
    hours: SprayHour[],
    thresholds: SprayWindowThresholds,
    fromHour: number,
): SprayWindowResult & { windows: SprayWindow[] } {
    const verdict = evaluateSprayWindow(day, thresholds);
    // 23: the day the clocks go forward.
    const none = hours.length >= 23 && computeSprayWindows(hours, thresholds).length === 0;
    return {
        ...verdict,
        status: verdict.status === 'CAUTION' && none ? 'UNSUITABLE' : verdict.status,
        windows: computeSprayWindows(hours, thresholds, { fromHour }),
    };
}

// ─── Disease risk ────────────────────────────────────────────────────

/**
 * How far back disease pressure is read, in days. Shared, so the block's page
 * and the notification judge the same days and never disagree.
 */
export const DISEASE_LOOKBACK_DAYS = 10;

export interface DiseaseDay {
    date: string;
    precipMm?: number | null;
    humidityMean?: number | null;
    tempMeanC?: number | null;
}

export type DiseaseRiskLevel = 'LOW' | 'MODERATE' | 'HIGH';

/**
 * Machine form of a disease-risk reason (#2490).
 *
 * Spray has carried `reasonCodes` beside its English `reasons` since #37 —
 * see `SprayReason` above and the split documented there. Disease never got
 * them, so its only form was an English sentence, and the push that
 * interpolates one reached a Bulgarian farmer in English.
 *
 * Codes mirror the spray namespace (`locations.smart.diseaseReason.<code>`),
 * so a UI surface can render them the way `SmartDefaultsBanner` already
 * renders spray's.
 */
export type DiseaseReasonCode = 'noSustainedWarmWet' | 'consecutiveWarmWetDays';

export interface DiseaseReason {
    code: DiseaseReasonCode;
    params: Record<string, number>;
}

export interface DiseaseRiskThresholds {
    /** A day is "conducive" if leaf-wetness proxy AND temperature band hold. */
    wetPrecipMm: number;
    wetHumidityPct: number;
    tempMinC: number;
    tempMaxC: number;
    /** Consecutive conducive days → risk level. */
    moderateRun: number;
    highRun: number;
}

export const DEFAULT_DISEASE_THRESHOLDS: DiseaseRiskThresholds = {
    wetPrecipMm: 0.2,
    wetHumidityPct: 90,
    tempMinC: 10,
    tempMaxC: 30,
    moderateRun: 2,
    highRun: 3,
};

export interface DiseaseRiskResult {
    level: DiseaseRiskLevel;
    conduciveDays: number;
    /** Longest run of consecutive conducive days. */
    maxConsecutive: number;
    /** English sentences — for AI/audit consumers. */
    reasons: string[];
    /** Structured codes+params — for i18n at the render layer (#2490). */
    reasonCodes: DiseaseReason[];
}

/** A day favours foliar disease when leaf wetness (rain OR high RH) meets a warm band. */
function isConducive(d: DiseaseDay, t: DiseaseRiskThresholds): boolean {
    const wet = (d.precipMm != null && d.precipMm >= t.wetPrecipMm) ||
        (d.humidityMean != null && d.humidityMean >= t.wetHumidityPct);
    const warm = d.tempMeanC != null && d.tempMeanC >= t.tempMinC && d.tempMeanC <= t.tempMaxC;
    return wet && warm;
}

/**
 * Disease pressure from a chronological run of days. Risk escalates with
 * the LONGEST consecutive conducive streak (sustained leaf wetness drives
 * infection), not the raw count.
 */
export function evaluateDiseaseRisk(
    days: DiseaseDay[],
    thresholds: DiseaseRiskThresholds = DEFAULT_DISEASE_THRESHOLDS,
): DiseaseRiskResult {
    let conduciveDays = 0;
    let run = 0;
    let maxConsecutive = 0;
    for (const d of days) {
        if (isConducive(d, thresholds)) {
            conduciveDays++;
            run++;
            if (run > maxConsecutive) maxConsecutive = run;
        } else {
            run = 0;
        }
    }
    let level: DiseaseRiskLevel = 'LOW';
    if (maxConsecutive >= thresholds.highRun) level = 'HIGH';
    else if (maxConsecutive >= thresholds.moderateRun) level = 'MODERATE';

    // Both forms, the same way `evaluateSprayWindow` returns both: the English
    // sentence for the AI prompt and the audit row, the code for anything a
    // person reads. See `SprayWindowResult`.
    const reasons: string[] = [];
    const reasonCodes: DiseaseReason[] = [];
    if (level === 'LOW') {
        reasons.push('No sustained warm-wet period');
        reasonCodes.push({ code: 'noSustainedWarmWet', params: {} });
    } else {
        reasons.push(`${maxConsecutive} consecutive warm-wet days favour foliar disease`);
        reasonCodes.push({ code: 'consecutiveWarmWetDays', params: { days: maxConsecutive } });
    }
    return { level, conduciveDays, maxConsecutive, reasons, reasonCodes };
}

// ─────────────────────────────── frost ────────────────────────────────

/**
 * One day's frost-relevant weather. A forecast day, usually — unlike
 * `SprayWeather` and `DiseaseDay`, which describe days that have happened.
 */
export interface FrostDay {
    /** `YYYY-MM-DD`. */
    date: string;
    /** Daily minimum air temperature at 2 m, °C. */
    tempMinC?: number | null;
}

export interface FrostThresholds {
    /** At or below this 2 m minimum ⇒ frost risk. */
    tempMinC: number;
}

/**
 * Owner ruling 2026-11-15: **2 °C, not 0 °C**, and one level rather than two.
 *
 * What we store is the 2 m AIR minimum, because that is what Open-Meteo's
 * `temperature_2m_min` reports. Ground frost forms on clear calm nights while
 * that reading is still above zero — radiative cooling makes the surface
 * typically 2-4 °C colder than the screen — so a 0 °C rule misses the nights
 * that actually kill seedlings.
 *
 * The cost is false warnings in spring, and that is the direction chosen
 * deliberately: a missed frost loses a sowing, an extra warning loses a day.
 * The same asymmetry decides the retraction rule in `agro-signals.ts`.
 */
export const DEFAULT_FROST_THRESHOLDS: FrostThresholds = {
    tempMinC: 2,
};

/**
 * Codes mirror the spray and disease namespaces
 * (`locations.smart.frostReason.<code>`), so a farmer-facing surface renders
 * Bulgarian through the catalogue rather than receiving an English sentence —
 * the #2490 split, which disease had to be retrofitted with.
 */
export type FrostReasonCode = 'frostExpected' | 'noFrostExpected' | 'noForecast';

export interface FrostReason {
    code: FrostReasonCode;
    params: Record<string, number>;
}

export interface FrostRiskResult {
    /** True only when a minimum is KNOWN and at or below the threshold. */
    atRisk: boolean;
    /** The minimum that decided it, or null when none was recorded. */
    tempMinC: number | null;
    /** English sentences — for AI/audit consumers. */
    reasons: string[];
    /** Structured codes+params — for i18n at the render layer (#2490). */
    reasonCodes: FrostReason[];
}

/**
 * Frost risk for ONE day.
 *
 * A missing minimum is NOT no-risk: it is `noForecast`, and `atRisk` is false
 * because we may not claim a warning we cannot support. The distinction lives
 * in `reasonCodes` so a caller can tell "we looked and it is fine" from "we
 * have nothing for this day" — the two states the client's horizon line
 * exists to keep apart, and the reason an absent signal beyond the forecast
 * horizon must never render as "checked, clear".
 */
export function evaluateFrostRisk(
    day: FrostDay,
    thresholds: FrostThresholds = DEFAULT_FROST_THRESHOLDS,
): FrostRiskResult {
    const tempMinC = day.tempMinC ?? null;
    if (tempMinC == null) {
        return {
            atRisk: false,
            tempMinC: null,
            reasons: [`No minimum temperature recorded for ${day.date}`],
            reasonCodes: [{ code: 'noForecast', params: {} }],
        };
    }
    // At or below, so the threshold itself is a frost day — the ruling is
    // "2 °C catches ground frost", and 2.0 exactly is the case it is about.
    if (tempMinC <= thresholds.tempMinC) {
        return {
            atRisk: true,
            tempMinC,
            reasons: [`Minimum ${tempMinC}°C at or below the ${thresholds.tempMinC}°C frost threshold`],
            reasonCodes: [{ code: 'frostExpected', params: { temp: tempMinC, threshold: thresholds.tempMinC } }],
        };
    }
    return {
        atRisk: false,
        tempMinC,
        reasons: [`Minimum ${tempMinC}°C exceeds the ${thresholds.tempMinC}°C frost threshold`],
        reasonCodes: [{ code: 'noFrostExpected', params: { temp: tempMinC, threshold: thresholds.tempMinC } }],
    };
}
