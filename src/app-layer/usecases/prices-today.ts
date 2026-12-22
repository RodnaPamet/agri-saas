/**
 * «Цени днес» — the price strip above a channel feed (approved 2026-11-14,
 * owner ruling 2026-12-22: a strip, not a screen; «Тенденции» stays the full
 * price screen).
 *
 * THIS MODULE SELECTS NOTHING OF ITS OWN. Price data has three consumers —
 * «Тенденции», the Home price block and this strip — and the third must not
 * be a third spelling of "the latest price for a commodity" or of "stale".
 * So each half delegates to the read that already answers it:
 *
 *   crops  (wheat, maize, barley, sunflower) → `getMarketReferences`, the
 *          ranked benchmark the Home block and contract pricing quote, and
 *          `isMarketReferenceStale`, the window that ranking used. This is
 *          what makes the strip fall back to МЗХ while ZarnoBorsa is stale.
 *   inputs (diesel, urea, dap, map, ammonium-nitrate) → `getPriceTrends`, and
 *          the Prices tab's own group selection and staleness
 *          (`selectPrimaryGroup` → `chartSeriesFor`, `isStale`), because
 *          `getMarketReferences` is per-tonne crops only by design and diesel
 *          must keep BOTH its with-tax and without-tax lines.
 *
 * A STALE PRICE IS SHOWN, never hidden (owner ruling 2026-12-22): every row
 * carries its own `observedOn` and a `stale` flag, and the client marks it
 * "not current". `day` is the farm's today in Europe/Sofia from the SERVER's
 * clock, so a phone with a wrong clock cannot relabel an old price as today's.
 */
import {
    getMarketReferences,
    getPriceTrends,
    isMarketReferenceStale,
} from './trends';
import { TREND_CROPS, type TrendCommodity } from '@/app-layer/schemas/trends.schemas';
import {
    chartSeriesFor,
    groupSeriesByRegionUnit,
    isStale,
    latestPoint,
    selectPrimaryGroup,
} from '@/components/trends/trends-helpers';
import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { farmToday } from '@/lib/calendar-day-key';
import type { Locale } from '@/lib/i18n/locales';
import type { RequestContext } from '../types';

export interface PriceTodayRow {
    /** Backend source slug; the client names it. */
    readonly source: string;
    /** Where the figure was published, when the series carries one. */
    readonly sourceUrl: string | null;
    /** The series' own localised label (diesel's two tax stages), or null. */
    readonly label: string | null;
    readonly region: string;
    /**
     * The MEASURE alone — `t`, `1000l`, `mt` — never the currency, which is
     * its own field. A client renders `{price} {currency}/{unit}`.
     *
     * Stored series units already carry the currency (`EUR/1000l`,
     * `USD/mt`, `EUR/t`), and passing them through printed «EUR/EUR/1000l»;
     * {@link measureUnit} takes it off. Never converted: a `mt` row is per
     * metric tonne as published.
     */
    readonly unit: string;
    readonly currency: string;
    readonly price: number;
    /** yyyy-mm-dd of the observation. */
    readonly observedOn: string;
    /** Past its source's freshness window. Shown, marked, never hidden. */
    readonly stale: boolean;
}

export interface PricesToday {
    readonly commodity: TrendCommodity;
    /** The farm's today (Europe/Sofia), yyyy-mm-dd, by the server's clock. */
    readonly day: string;
    /** Empty when the commodity has no price at all. */
    readonly prices: readonly PriceTodayRow[];
}

/**
 * A stored unit with its currency prefix removed: `EUR/1000l` → `1000l`,
 * `USD/mt` → `mt`, `EUR/t` → `t`. A unit that does not start with its own
 * currency (`t`, as a crop benchmark is quoted) is returned unchanged, so the
 * function is safe to apply to every row.
 */
export function measureUnit(unit: string, currency: string): string {
    const prefix = `${currency}/`;
    return unit.toUpperCase().startsWith(prefix.toUpperCase()) ? unit.slice(prefix.length) : unit;
}

/**
 * The range the input half reads. A year, not a month: the World Bank series
 * publish monthly with a ~45-day lag, so a one-month window would return no
 * points for a perfectly ordinary urea price and the strip would claim there
 * are none rather than show it dated. The payload is Redis-cached per range.
 */
const INPUT_RANGE = '1y';

const CROP_SET: ReadonlySet<string> = new Set(TREND_CROPS);

export async function getPricesToday(
    ctx: RequestContext,
    commodity: TrendCommodity,
    locale: Locale,
    now: Date = new Date(),
): Promise<PricesToday> {
    // #1325 / #2626: the two reads below are tenant-INDEPENDENT and assert
    // nothing, so the market-surface gate is this caller's. A PAST_DUE farm
    // gets the same 403 here that «Тенденции» gives it.
    await assertNotPastDueRestricted(ctx, 'trends');
    const day = farmToday(now);
    if (CROP_SET.has(commodity)) {
        const refs = await getMarketReferences([commodity], now);
        const ref = refs.get(commodity);
        return {
            commodity,
            day,
            prices: ref
                ? [
                      {
                          source: ref.source,
                          sourceUrl: null,
                          label: null,
                          region: 'BG',
                          unit: 't',
                          currency: ref.currency,
                          price: ref.pricePerTonne,
                          observedOn: ref.observedAt,
                          stale: isMarketReferenceStale(ref, now),
                      },
                  ]
                : [],
        };
    }

    const payload = await getPriceTrends(commodity, INPUT_RANGE, locale);
    const group = selectPrimaryGroup(groupSeriesByRegionUnit(payload.series));
    const prices: PriceTodayRow[] = [];
    for (const s of group ? chartSeriesFor(group) : []) {
        const point = latestPoint(s);
        if (!point) continue;
        prices.push({
            source: s.source,
            sourceUrl: s.sourceUrl,
            label: s.label,
            region: s.region,
            unit: measureUnit(s.unit, s.currency),
            currency: s.currency,
            price: point.price,
            observedOn: point.date,
            stale: isStale(s, payload.generatedAt),
        });
    }
    return { commodity, day, prices };
}
