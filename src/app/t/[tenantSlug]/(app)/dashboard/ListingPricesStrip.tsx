'use client';

/**
 * What each crop is offered for on the exchange, on «Табло» (owner,
 * 2026-12-28). The lowest asking price per crop; a tap opens the exchange on
 * that crop's offers.
 *
 * These are asking prices, possibly one seller's, so the strip is named for the
 * exchange and stands apart from the market price in the card below it.
 *
 * Nothing is drawn while it loads, when no crop is on offer, or when the farm
 * may not see the exchange (the module is off, or a payment is overdue: 403).
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useEffect } from 'react';

import { Card } from '@/components/ui/card';
import { Heading } from '@/components/ui/typography';
import type { ApiClientError } from '@/lib/api-client';
import { formatPricePerTonne } from '@/lib/exchange/currency';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { commodityLabel } from '@/lib/market/commodity-label';
import { CACHE_KEYS } from '@/lib/swr-keys';
import { useTenantHref } from '@/lib/tenant-context-provider';

interface LowestPrices {
    prices: { commodity: string; pricePerTonne: string; priceCurrency: string }[];
}

export default function ListingPricesStrip() {
    const t = useTranslations('dashboard.listingPrices');
    const tExchange = useTranslations('exchange.client');
    const tCommodity = useTranslations('trends.commodities');
    const { formatFixed } = useNumberFormat();
    const href = useTenantHref();
    const { data, error, mutate } = useTenantSWR<LowestPrices>(
        CACHE_KEYS.dashboard.listingPrices(),
        // The hook would keep showing prices this component has just dropped.
        { keepPreviousData: false, shouldRetryOnError: false },
    );

    // A refusal takes the saved prices with it; a lost connection does not.
    const refused = (error as Partial<ApiClientError> | undefined)?.status === 403;
    useEffect(() => {
        if (refused) void mutate(undefined, { revalidate: false });
    }, [refused, mutate]);
    if (refused || !data?.prices?.length) return null;

    return (
        <Card>
            <section aria-labelledby="listing-prices-heading" className="space-y-default">
                <Heading level={3} id="listing-prices-heading">
                    {t('title')}
                </Heading>
                <ul className="flex gap-tight overflow-x-auto p-1 -m-1">
                    {data.prices.map(({ commodity, pricePerTonne, priceCurrency }) => {
                        const price = Number(pricePerTonne);
                        return (
                            <li key={commodity} className="shrink-0">
                                <Link
                                    href={href(`/exchange?side=SELL&kind=CULTURE&commodity=${commodity}`)}
                                    className="block min-h-11 rounded-lg border border-border-subtle px-3 py-2 transition-colors hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                                >
                                    <span className="block text-xs text-content-muted">
                                        {commodityLabel(tCommodity, commodity)}
                                    </span>
                                    <span className="block whitespace-nowrap text-sm font-semibold text-content-emphasis tabular-nums">
                                        {t('from', {
                                            price: formatPricePerTonne(
                                                formatFixed(price, Number.isInteger(price) ? 0 : 2),
                                                priceCurrency,
                                                tExchange('unitTonne'),
                                            ),
                                        })}
                                    </span>
                                </Link>
                            </li>
                        );
                    })}
                </ul>
            </section>
        </Card>
    );
}
