'use client';

/**
 * «Цени днес» — the strip pinned above a channel feed (approved 2026-11-14;
 * owner ruling 2026-12-22: a strip, not a screen, with «Всички цени» leading
 * to «Тенденции», which stays the full price screen).
 *
 * Shown on the nine channels that have a price series — the four crops and
 * the five inputs — decided from the channel `key` the directory already
 * returned, so any other channel issues no request at all.
 *
 * EVERY RULE IS THE SERVER'S (`GET /trends/today`): which price leads, which
 * window makes it stale, what "today" is. This component renders. A stale
 * price is SHOWN with its date and «не е актуална» — never hidden, never
 * presented as today's (owner ruling 2026-12-22).
 *
 * A failed or pending read renders NOTHING: the strip is supplementary, and a
 * skeleton or an error card above every feed would cost more attention than
 * the information is worth. A farm whose market surfaces are past-due
 * restricted gets a 403 here and therefore no strip, which is the same answer
 * «Тенденции» gives it.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Badge } from '@/components/ui/badge';
import { Heading } from '@/components/ui/typography';
import { sourceLabelKey } from '@/components/trends/trends-helpers';
import { TREND_CHARTABLE } from '@/app-layer/schemas/trends.schemas';
import useSWR from 'swr';

import { apiGet } from '@/lib/api-client';
import { CACHE_KEYS } from '@/lib/swr-keys';
import { formatDate } from '@/lib/format-date';
import { formatDecimal } from '@/lib/number-format';

interface PriceTodayRow {
    source: string;
    sourceUrl: string | null;
    label: string | null;
    region: string;
    unit: string;
    currency: string;
    price: number;
    observedOn: string;
    stale: boolean;
}

interface PricesTodayWire {
    commodity: string;
    day: string;
    prices: PriceTodayRow[];
}

const CHARTABLE: ReadonlySet<string> = new Set(TREND_CHARTABLE);

/**
 * The commodity a channel quotes, or null. Only `crop:` and `input:` keys
 * name a commodity, and only the nine chartable ones have a series; an
 * oblast or topic channel, or a crop nothing quotes (rapeseed), gets no strip.
 */
export function channelPriceCommodity(channelKey: string | undefined | null): string | null {
    if (!channelKey) return null;
    const match = /^(?:crop|input):(.+)$/.exec(channelKey);
    const commodity = match?.[1];
    return commodity && CHARTABLE.has(commodity) ? commodity : null;
}

/** Ten minutes: a feed lands a few times a day, and midnight moves «днес». */
const REFRESH_MS = 10 * 60_000;
/** Module-level so the hook's options keep one identity across renders. */
const SWR_OPTIONS = { refreshInterval: REFRESH_MS } as const;

/**
 * The farm comes in as a PROP, from the page that already has it, rather than
 * from the tenant context: the feed client is slug-driven throughout, and its
 * suites mount it without a provider. The key is the same absolute URL
 * `useTenantSWR` would build, so the two dedupe.
 */
export function PricesTodayStrip({
    tenantSlug,
    channelKey,
}: {
    tenantSlug: string;
    channelKey: string | undefined;
}) {
    const t = useTranslations('channels.pricesToday');
    const tTrends = useTranslations('trends');
    const commodity = channelPriceCommodity(channelKey);
    const { data } = useSWR<PricesTodayWire>(
        commodity
            ? `/api/t/${encodeURIComponent(tenantSlug)}${CACHE_KEYS.trends.today(commodity)}`
            : null,
        (url: string) => apiGet<PricesTodayWire>(url),
        SWR_OPTIONS,
    );

    // A payload without the list is not an answer: render nothing rather
    // than throw above the feed it is supplementary to.
    if (!commodity || !data || !Array.isArray(data.prices)) return null;

    return (
        <section
            aria-label={t('title')}
            className="rounded-lg border border-border-subtle bg-bg-muted px-3 py-2 text-sm"
        >
            <div className="flex items-baseline justify-between gap-tight">
                {/* Panel-sized (level 3), but an <h2> in the outline: the
                  * feed's own title is the page's <h1>. */}
                <Heading level={3} as="h2">{t('title')}</Heading>
                <Link
                    href={`/t/${encodeURIComponent(tenantSlug)}/trends`}
                    className="text-xs text-content-muted underline underline-offset-2"
                >
                    {t('allPrices')}
                </Link>
            </div>
            {data.prices.length > 0 ? (
                <ul className="mt-tight space-y-tight">
                    {data.prices.map((p, i) => (
                        <li
                            key={`${p.source}:${p.region}:${p.label ?? ''}:${i}`}
                            className="flex flex-wrap items-baseline justify-between gap-x-default"
                        >
                            <span className="text-content-muted">
                                {[p.label, tTrends(`sources.${sourceLabelKey(p.source)}`)]
                                    .filter(Boolean)
                                    .join(' · ')}
                            </span>
                            <span className="flex flex-wrap items-baseline gap-x-tight">
                                <span className="font-[560] tabular-nums">
                                    {formatDecimal(p.price)} {p.currency}/{p.unit}
                                </span>
                                <span className="text-xs text-content-muted">
                                    {t('asOf', { date: formatDate(p.observedOn) })}
                                </span>
                                {p.stale ? (
                                    <Badge variant="warning" size="sm">
                                        {t('notCurrent')}
                                    </Badge>
                                ) : null}
                            </span>
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="mt-tight text-xs text-content-muted">{t('noPrices')}</p>
            )}
        </section>
    );
}
