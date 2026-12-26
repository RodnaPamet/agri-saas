/**
 * Where a crop is in its year, from the МЗХ calendar the product already cites.
 *
 * The satellite summary told a farm to check its wheat for harvest maturity on
 * 26 December (owner, 2026-12-26): the model had a date and a low moisture
 * index, and guessed the stage. This states it instead.
 */
import { CALENDAR, windowCovers } from './calendar/load';

const DAY = 86_400_000;
/** Day of a fixed non-leap year, so ranges compare without a year. */
const dayOf = (monthDay: string): number =>
    Math.round((Date.parse(`2001-${monthDay === '02-29' ? '02-28' : monthDay}T00:00:00Z`) - Date.UTC(2001, 0, 1)) / DAY);
/** Days from `a` forward to `b`, round the turn of the year. */
const ahead = (a: number, b: number): number => (b - a + 365) % 365;

interface Range {
    from: string;
    to: string;
}

/** The earliest start and latest end over the crop's windows of one kind. */
function rangeOf(commodity: string, kind: 'sowing' | 'harvest'): Range | null {
    const windows = CALENDAR.crops
        .filter((c) => c.commodityCanonical === commodity)
        .flatMap((c) => c.windows)
        .filter((w) => w.kind === kind);
    if (windows.length === 0) return null;
    return {
        from: windows.map((w) => w.from).sort()[0]!,
        to: windows.map((w) => w.to).sort().at(-1)!,
    };
}

const weeks = (days: number): string => `about ${Math.max(1, Math.round(days / 7))} weeks`;

/**
 * One line for the model, or `null` for a crop the calendar has no dates for.
 * `today` is `YYYY-MM-DD`. Dates are `MM-DD`.
 */
export function cropSeasonLine(commodity: string, today: string): string | null {
    const sowing = rangeOf(commodity, 'sowing');
    if (!sowing) return null;
    const harvest = rangeOf(commodity, 'harvest');
    const monthDay = today.slice(5);
    const day = dayOf(monthDay);
    const sown = `sown ${sowing.from} to ${sowing.to}`;
    if (!harvest) return `${commodity}: ${sown}`;

    const facts = `${commodity}: ${sown}, harvested ${harvest.from} to ${harvest.to}`;
    if (windowCovers(harvest, monthDay)) return `${facts}. Now: harvest time`;
    if (windowCovers(sowing, monthDay)) return `${facts}. Now: sowing time`;
    const toHarvest = ahead(day, dayOf(harvest.from));
    const toSowing = ahead(day, dayOf(sowing.from));
    return toHarvest < toSowing
        ? `${facts}. Now: in the ground and growing, harvest is ${weeks(toHarvest)} away`
        : `${facts}. Now: NOT in the ground, next sowing is ${weeks(toSowing)} away`;
}
