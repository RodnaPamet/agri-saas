/**
 * Which SEASON a cost and a planting are talking about, as one comparable key.
 *
 * A farmer-typed `CROP` cost replaces the measured use of the same kind on the
 * same crop in the same season (#1530; per kind since 2026-12-24). That needs
 * the two sides to produce the SAME key, and they arrive with different
 * information:
 *
 *   · a typed `CostEntry` has an optional `seasonId` and a required
 *     `incurredOn`;
 *   · a use has the `Planting` it was for, whose season comes through
 *     `cropPlan.seasonId` — or, on a farm that keeps its crop on the parcel,
 *     no planting and only the harvest year of the day of use.
 *
 * Owner ruling 2026-10-10 — **the Season containing the date, else its year**.
 * That is what makes the two sides meet: a cost dated inside a Season resolves
 * to that Season's id, which is exactly what a planting of that Season
 * carries. No season picker on the phone, and no new column.
 *
 * The year is the HARVEST year (`harvest-year.ts`), not the calendar one the
 * ruling was first built with. The fallback had nothing to meet then, so no
 * figure moved; it meets a use on a parcel now, and those are filed by harvest.
 *
 * ## Why a tagged string and not a nullable id
 *
 * `S:<id>` and `Y:<year>` are different kinds of answer and must never
 * collide. A plain `string | null` would make "no season" one key shared by
 * every unseasoned cost and every unseasoned planting across all years — so a
 * typed 2024 cost would supersede a 2026 planting's consumption cost. Tagging
 * keeps the fallback year-specific.
 *
 * ## The edge this leaves, deliberately
 *
 * A typed cost dated OUTSIDE every Season falls back to `Y:<year>`, and can
 * therefore only replace a use whose planting ALSO has no season. A planting
 * inside a Season keeps its consumption cost. That is the honest outcome: the
 * farm said the cost belongs to a period it has not defined as a season, and
 * guessing the nearest one would move money on a guess. It is also why the
 * fallback is the YEAR and not "no season at all".
 */

import { currentHarvestYear, seasonHarvestYear } from './harvest-year';

/** A season identity that a cost and a planting can be compared on. */
export type CostSeasonKey = string;

/** Seasons as this module needs them — id plus the window. */
export interface SeasonWindow {
    id: string;
    startDate: Date;
    endDate: Date;
    /** The harvest it is for, when the farm said so. */
    year?: number | null;
}

/** The key for a known Season id. */
export function seasonKeyOf(seasonId: string): CostSeasonKey {
    return `S:${seasonId}`;
}

/** The key for a harvest year. */
export function yearKeyOf(year: number): CostSeasonKey {
    return `Y:${year}`;
}

/**
 * The key a planting contributes — its Season when it has one, else the year
 * of the date the caller counts as its own (null here, so `seasonKeyOfUse` can
 * fall back to the harvest year).
 */
export function plantingSeasonKey(seasonId: string | null | undefined): CostSeasonKey | null {
    return seasonId != null ? seasonKeyOf(seasonId) : null;
}

/**
 * The key a typed cost contributes.
 *
 * `seasonId` wins when the farmer linked one — an explicit answer beats an
 * inferred one. Otherwise the Season whose window CONTAINS `incurredOn`, and
 * failing that the harvest year.
 *
 * Both bounds are INCLUSIVE. A cost dated exactly on a season's `endDate`
 * belongs to it; treating the end as exclusive would drop the last day of
 * every season into the year fallback, where it would stop superseding the
 * plantings it was typed for — one wrong day per season, and invisible.
 *
 * Overlapping seasons are resolved DETERMINISTICALLY rather than refused:
 * earliest `startDate`, then lowest id. Nothing in the schema forbids two
 * seasons covering one date, and a rule that depended on row order would move
 * money between refreshes. Refusing would be worse — it would withhold a
 * figure over a data shape the farm is allowed to have.
 */
export function costSeasonKey(
    cost: { seasonId: string | null | undefined; incurredOn: Date },
    seasons: readonly SeasonWindow[],
): CostSeasonKey {
    if (cost.seasonId != null) return seasonKeyOf(cost.seasonId);

    const t = cost.incurredOn.getTime();
    let best: SeasonWindow | null = null;
    for (const s of seasons) {
        if (t < s.startDate.getTime() || t > s.endDate.getTime()) continue;
        if (
            best == null ||
            s.startDate.getTime() < best.startDate.getTime() ||
            (s.startDate.getTime() === best.startDate.getTime() && s.id < best.id)
        ) {
            best = s;
        }
    }
    if (best != null) return seasonKeyOf(best.id);

    return yearKeyOf(currentHarvestYear(cost.incurredOn));
}

/**
 * Every key a typed cost answers for: its season, and a harvest year for the
 * uses no planting carries. That is the linked season's when the farmer chose
 * one, and the harvest year of its own date otherwise, because a use is filed
 * by its own date too: where a Season is the calendar year, fertiliser bought
 * and spread in November is for the next harvest on both sides, and the
 * Season's year would count it twice. A linked season that is not in `seasons`
 * has no known year and answers for itself alone.
 */
export function costSeasonKeys(
    cost: { seasonId: string | null | undefined; incurredOn: Date },
    seasons: readonly SeasonWindow[],
): CostSeasonKey[] {
    const key = costSeasonKey(cost, seasons);
    if (cost.seasonId == null) return [...new Set([key, yearKeyOf(currentHarvestYear(cost.incurredOn))])];
    const season = seasons.find((s) => s.id === cost.seasonId);
    return season ? [key, yearKeyOf(seasonHarvestYear(season))] : [key];
}

/** The key a use contributes: its planting's season, else its harvest year. */
export function seasonKeyOfUse(use: { seasonId: string | null; harvestYear: number }): CostSeasonKey {
    return plantingSeasonKey(use.seasonId) ?? yearKeyOf(use.harvestYear);
}

/** The (crop, kind of cost, season) identity the replacement rule is keyed on. */
export function cropSeasonKey(commodity: string, category: string, season: CostSeasonKey): string {
    return `${commodity}/${category}@${season}`;
}
