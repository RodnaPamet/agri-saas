/**
 * The series the «Последна цена» tile on «Тенденции» quotes, for a screen that
 * shows one price without the chart: the dashboard card and the strip above a
 * price channel. Through the tab's own helpers, so the same series give the
 * same answer. The card leaves our own listings out of what it passes in.
 *
 * @module components/trends/headline-series
 */
import {
    chartSeriesFor,
    groupSeriesByRegionUnit,
    leadSeriesOf,
    selectPrimaryGroup,
    type TrendPricesResponse,
    type TrendSeries,
} from './trends-helpers';

export function headlineSeries(data: TrendPricesResponse | undefined): TrendSeries | null {
    if (!data?.series) return null;
    const group = selectPrimaryGroup(groupSeriesByRegionUnit(data.series), data.generatedAt);
    return group && leadSeriesOf({ ...group, series: chartSeriesFor(group) }, data.generatedAt);
}
