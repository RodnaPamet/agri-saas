'use client';

/**
 * «Цени днес»: the commodity's price above the feed of its own channel (OD51).
 *
 * It has no rule of its own. It makes the request «Тенденции» and the
 * dashboard card make (one SWR key, so one answer) and quotes the figure the
 * «Последна цена» tile quotes, through the same helpers and with the same
 * provenance line. So the choice of price (OD77), its age and the words for
 * both change here when they change there.
 *
 * Nothing is drawn while the price loads, when there is none, or when the farm
 * may not see prices: the route answers 403 to a farm restricted for a failed
 * payment, as it does on «Тенденции».
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect } from 'react';
import useSWR from 'swr';

import { TrendCommodity } from '@/app-layer/schemas/trends.schemas';
import { SeriesProvenance } from '@/components/trends/SeriesProvenance';
import {
    chartSeriesFor,
    groupSeriesByRegionUnit,
    latestPoint,
    leadSeriesOf,
    selectPrimaryGroup,
    type TrendPricesResponse,
    type TrendSeries,
} from '@/components/trends/trends-helpers';
import { Heading, textLinkVariants } from '@/components/ui/typography';
import { apiGet, type ApiClientError } from '@/lib/api-client';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { BENCHMARK_REGION } from '@/lib/market/price-choice';
import { CACHE_KEYS } from '@/lib/swr-keys';

/** The range «Тенденции» opens on and the dashboard card reads. */
const RANGE = '3m';

/**
 * The commodity a channel is about, when it has a price series. The `crop:` /
 * `input:` prefix is the channel catalogue's; a region's channel names no
 * commodity, and six of the crops are quoted by nobody.
 */
export function channelPriceCommodity(channelKey: string | undefined): TrendCommodity | null {
    const named = /^(?:crop|input):(.+)$/.exec(channelKey ?? '')?.[1];
    const parsed = TrendCommodity.safeParse(named);
    return parsed.success ? parsed.data : null;
}

/** The series the «Последна цена» tile on «Тенденции» quotes, or null. */
function headlineSeries(data: TrendPricesResponse | undefined): TrendSeries | null {
    if (!data?.series) return null;
    const group = selectPrimaryGroup(groupSeriesByRegionUnit(data.series), data.generatedAt);
    return group && leadSeriesOf({ ...group, series: chartSeriesFor(group) }, data.generatedAt);
}

export function PricesTodayStrip({
    tenantSlug,
    channelKey,
}: {
    tenantSlug: string;
    channelKey: string | undefined;
}) {
    const t = useTranslations('channels');
    const tTrends = useTranslations('trends');
    const { formatFixed } = useNumberFormat();
    const commodity = channelPriceCommodity(channelKey);
    const { data, error, mutate } = useSWR<TrendPricesResponse, Partial<ApiClientError>>(
        commodity && `/api/t/${tenantSlug}${CACHE_KEYS.trends.prices(commodity, RANGE)}`,
        (url: string) => apiGet<TrendPricesResponse>(url),
        { shouldRetryOnError: false },
    );

    // SWR keeps the last answer beside an error. A dropped connection may leave
    // a dated price on the screen; a refusal may not, so the answer is dropped:
    // hidden only, it would return with the next error of another kind.
    const refused = error?.status === 403;
    useEffect(() => {
        if (refused) void mutate(undefined, { revalidate: false });
    }, [refused, mutate]);
    if (refused) return null;

    const series = headlineSeries(data);
    const latest = series && latestPoint(series);
    if (!data || !series || !latest) return null;

    return (
        <section
            aria-labelledby="channel-prices-today"
            className="rounded-lg border border-border-subtle bg-bg-default px-3 py-2"
        >
            <div className="flex items-center justify-between gap-default">
                <Heading level={3} as="h2" id="channel-prices-today">
                    {t('pricesToday')}
                </Heading>
                <Link
                    href={`/t/${tenantSlug}/trends?commodity=${commodity}`}
                    className={`${textLinkVariants({ tone: 'link' })} text-sm pointer-coarse:min-h-11`}
                >
                    {tTrends('title')}
                </Link>
            </div>
            <div className="flex flex-wrap items-baseline gap-x-default">
                <p className="text-sm font-semibold text-content-emphasis tabular-nums">
                    {/* A served unit names its currency: `EUR/t`, `EUR/1000l`. */}
                    {formatFixed(latest.price, Number.isInteger(latest.price) ? 0 : 2)} {series.unit}
                    {/* An EU or world figure is not the local one. */}
                    {series.region !== BENCHMARK_REGION ? ` (${series.region})` : null}
                </p>
                <SeriesProvenance series={series} generatedAt={data.generatedAt} />
            </div>
        </section>
    );
}
