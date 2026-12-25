/**
 * Which inputs a harvest derives from: the season rule, as pure functions.
 *
 * Owner decisions:
 *   - 2026-12-13 (#3504): a harvest derives from the lots consumed on its field
 *     since the field's previous harvest.
 *   - 2026-12-24: loads of the same crop from the same field are ONE harvest
 *     when each is within `SAME_HARVEST_GAP_DAYS` of the load before it. A field
 *     combined over three days, or a crop picked every two weeks, is not three
 *     seasons, and the second load must not lose the seed the first one had.
 *
 * "Day" is the farm's calendar day (Europe/Sofia), because a harvest typed with
 * a date picker is stored at 00:00Z while field work carries the minute it was
 * done: compared as instants, a spray at 09:00 falls after the harvest of the
 * same day. The rule leans towards listing a lot too many rather than one too
 * few, because this is what a food-safety recall reads:
 *   - work done on the harvest's own day counts for that harvest;
 *   - work done later on the previous harvest's day counts for BOTH;
 *   - a harvest that names no crop (a farm activity) within the gap is taken as
 *     another load of the same harvest, not as the end of a season.
 *
 * @module inventory/harvest-season
 */
import { FARM_TIME_ZONE, dayKeyInTz, dayKeyToInstant, farmDayRange } from '@/lib/calendar-day-key';

/** Owner decision 2026-12-24. Measured in farm days from the PREVIOUS load. */
export const SAME_HARVEST_GAP_DAYS = 30;

/** Most DERIVATION parents one harvest auto-links from its field (#3504). */
export const HARVEST_DERIVATION_PARENT_CAP = 500;

/** One harvest recorded on a field. */
export interface FieldHarvest {
    /** The farm day it happened. */
    day: string;
    /** The harvested item; null for a harvest that named none. */
    itemId: string | null;
    /** The latest instant recorded for that day and item. */
    at: Date;
}

/** One lot consumed on a field at one instant. */
export interface FieldConsumption {
    lotId: string;
    at: Date;
}

export function farmDayOf(at: Date): string {
    return dayKeyInTz(at, FARM_TIME_ZONE);
}

/** The first instant AFTER `at`'s farm day. */
export function endOfFarmDay(at: Date): Date {
    return farmDayRange(farmDayOf(at)).end;
}

function daysBetween(earlier: string, later: string): number {
    return Math.round((dayKeyToInstant(later).getTime() - dayKeyToInstant(earlier).getTime()) / 86_400_000);
}

/**
 * The instant of the harvest that ended the season before `load`, or null when
 * the field has none on record.
 *
 * Walks back from the load through its own harvest first (same crop, each load
 * within the gap of the one after it), then takes the newest harvest on a day
 * before that harvest's FIRST load. A different crop taken in between does not
 * split it, and harvests on the same day never bound each other.
 */
export function previousHarvestOf(
    harvests: readonly FieldHarvest[],
    load: { day: string; itemId: string },
): Date | null {
    const earlier = harvests
        .filter((h) => h.day < load.day)
        .sort((a, b) => (a.day === b.day ? b.at.getTime() - a.at.getTime() : a.day < b.day ? 1 : -1));

    let firstLoadDay = load.day;
    for (const h of earlier) {
        if (h.itemId !== null && h.itemId !== load.itemId) continue;
        if (daysBetween(h.day, firstLoadDay) > SAME_HARVEST_GAP_DAYS) break;
        firstLoadDay = h.day;
    }
    return earlier.find((h) => h.day < firstLoadDay)?.at ?? null;
}

/**
 * The lots consumed after `after` and up to the end of the harvest's farm day,
 * newest use first. Not capped: the caller decides what a cut means.
 */
export function lotsConsumedInSeason(
    consumptions: readonly FieldConsumption[],
    window: { after: Date | null; harvestedAt: Date },
): string[] {
    const end = endOfFarmDay(window.harvestedAt).getTime();
    const after = window.after?.getTime() ?? -Infinity;
    const inWindow = consumptions
        .filter((c) => c.at.getTime() > after && c.at.getTime() < end)
        .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.lotId < b.lotId ? -1 : 1));
    return [...new Set(inWindow.map((c) => c.lotId))];
}

// ─── The marker a harvest lot carries ───────────────────────────────

/**
 * `InventoryLot.attributesJson.derivationWindow` — how a harvest lot's
 * DERIVATION parents were chosen, so a trace can say what it vouches for.
 *
 * Version 1 (#3508) held only `previousHarvestAt`; version 2 is the rule above.
 * Links are append-only, so when a date is corrected, a harvest is withdrawn or
 * work is recorded late, missing links are ADDED and the ones that no longer
 * belong are named in `outsideParentLotIds`.
 *
 * A lot minted before the marker carries none, and is not given one: its links
 * genuinely were not season-bounded. Holds ids and instants the server wrote,
 * never author text.
 */
export type HarvestDerivationWindow = {
    version: 1 | 2;
    /** Where the season began; null when no earlier harvest is on record. */
    previousHarvestAt: string | null;
    /** The harvest's own instant when the window was last computed (version 2). */
    harvestedAt?: string;
    /** The season held more input lots than one harvest links; the oldest uses were left out. */
    truncated?: true;
    /** Parents a person named (`sourceLotIds`), which no season rule judges. */
    explicitParentLotIds?: string[];
    /** Parents linked earlier that the season no longer holds. */
    outsideParentLotIds?: string[];
};

export function harvestDerivationWindow(input: {
    previousHarvestAt: Date | null;
    harvestedAt: Date;
    truncated: boolean;
    explicitParentLotIds?: readonly string[];
    outsideParentLotIds?: readonly string[];
}): HarvestDerivationWindow {
    return {
        version: 2,
        previousHarvestAt: input.previousHarvestAt?.toISOString() ?? null,
        harvestedAt: input.harvestedAt.toISOString(),
        ...(input.truncated ? { truncated: true as const } : {}),
        ...(input.explicitParentLotIds?.length ? { explicitParentLotIds: [...input.explicitParentLotIds].sort() } : {}),
        ...(input.outsideParentLotIds?.length ? { outsideParentLotIds: [...input.outsideParentLotIds].sort() } : {}),
    };
}

function record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function idList(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const ids = value.filter((v): v is string => typeof v === 'string');
    return ids.length ? ids : undefined;
}

/** The marker on a lot, or null when it has none this build can read. */
export function readDerivationWindow(attributesJson: unknown): HarvestDerivationWindow | null {
    const marker = record(record(attributesJson)?.derivationWindow);
    if (!marker || (marker.version !== 1 && marker.version !== 2)) return null;
    return {
        version: marker.version,
        previousHarvestAt: typeof marker.previousHarvestAt === 'string' ? marker.previousHarvestAt : null,
        ...(typeof marker.harvestedAt === 'string' ? { harvestedAt: marker.harvestedAt } : {}),
        ...(marker.truncated === true ? { truncated: true as const } : {}),
        ...(idList(marker.explicitParentLotIds) ? { explicitParentLotIds: idList(marker.explicitParentLotIds) } : {}),
        ...(idList(marker.outsideParentLotIds) ? { outsideParentLotIds: idList(marker.outsideParentLotIds) } : {}),
    };
}

/** The field a harvest lot came from, or null when none was recorded. */
export function harvestedFromParcelId(attributesJson: unknown): string | null {
    const id = record(attributesJson)?.harvestedFromParcelId;
    return typeof id === 'string' && id ? id : null;
}

/**
 * Whether the harvest that made a lot named its field: `true` / `false`, or
 * null for a lot no marker says a harvest made (bought, blended, or harvested
 * before the marker existed). `false` means nothing could be linked to it, so
 * an empty list of sources says nothing about what was used.
 */
export function harvestFieldRecorded(attributesJson: unknown): boolean | null {
    if (harvestedFromParcelId(attributesJson)) return true;
    return readDerivationWindow(attributesJson) ? false : null;
}

/**
 * How a DERIVATION link came to be, written on the link itself (`LotLink.note`)
 * when it is made. Links are append-only, so it is the fact at the time, not a
 * later reading of the harvest's marker:
 *   - `FIELD` — inferred: the lot was used on the harvested field in its season;
 *   - `NAMED` — a person named this source on the harvest (also when the field
 *     would have given it).
 * A link written before this existed carries no note, and reads `NOT_RECORDED`:
 * nothing kept says which it was, and it is not guessed.
 */
export type DerivationLinkOrigin = 'FIELD' | 'NAMED' | 'NOT_RECORDED';

export const DERIVATION_LINK_NOTE = {
    FIELD: 'origin:field',
    NAMED: 'origin:named',
} as const satisfies Record<Exclude<DerivationLinkOrigin, 'NOT_RECORDED'>, string>;

export function derivationLinkOrigin(note: string | null | undefined): DerivationLinkOrigin {
    if (note === DERIVATION_LINK_NOTE.FIELD) return 'FIELD';
    if (note === DERIVATION_LINK_NOTE.NAMED) return 'NAMED';
    return 'NOT_RECORDED';
}

/**
 * What the trace may say about ONE derivation link:
 *   - `BOUNDED` — an input of the harvest's own season;
 *   - `NO_EARLIER_HARVEST` — the field has no earlier harvest on record, so the
 *     link may be from any season before it;
 *   - `OUTSIDE_SEASON` — linked before a correction; the season no longer holds it;
 *   - `CHOSEN` — a person named this source;
 *   - `NOT_BOUNDED` — the harvest was recorded before the season rule existed.
 */
export type DerivationSeasonState =
    | 'BOUNDED'
    | 'NO_EARLIER_HARVEST'
    | 'OUTSIDE_SEASON'
    | 'CHOSEN'
    | 'NOT_BOUNDED';

export function derivationSeasonState(harvestLotAttributes: unknown, parentLotId: string): DerivationSeasonState {
    const marker = readDerivationWindow(harvestLotAttributes);
    if (!marker) return 'NOT_BOUNDED';
    if (marker.explicitParentLotIds?.includes(parentLotId)) return 'CHOSEN';
    if (marker.outsideParentLotIds?.includes(parentLotId)) return 'OUTSIDE_SEASON';
    if (marker.previousHarvestAt) return 'BOUNDED';
    // No field recorded: nothing was auto-linked, so whatever is linked was named.
    return harvestedFromParcelId(harvestLotAttributes) ? 'NO_EARLIER_HARVEST' : 'CHOSEN';
}
