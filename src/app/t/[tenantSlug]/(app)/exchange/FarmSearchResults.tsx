'use client';

/**
 * The farms Борса's search found, above the offers — as on the iPhone (#3861).
 *
 * Published farms only: the directory reads the public projection, and a farm
 * that withdraws its page leaves it at once. So nothing here is written to
 * disk (`/api/public/farms` is not in `PERSISTABLE_PATHS`).
 *
 * Asked only once somebody searches (`boardFarmSearch`), and never per
 * keystroke: the toolbar already settles the typed text before it reaches the
 * filter state. No automatic retry and no refetch on focus, because the
 * anonymous read limit is shared by everybody behind one address.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import useSWR from 'swr';

import { Button } from '@/components/ui/button';
import { ArrowUpRight } from '@/components/ui/icons/nucleo';
import { Skeleton } from '@/components/ui/skeleton';
import { Heading } from '@/components/ui/typography';
import { apiGet } from '@/lib/api-client';
import { FARM_SEARCH_LIMIT, type FarmHit, type FarmSearch } from '@/lib/exchange/farm-search';

/** Shown before «Покажи всички», so the farms do not push the offers away. */
const FIRST = 5;

export function FarmSearchResults({
    search,
    publishHref,
}: {
    search: FarmSearch;
    /** The farm's own publishing screen, or null for somebody who may not use it. */
    publishHref: string | null;
}) {
    const t = useTranslations('exchange.farms');
    // Keyed by the search it was pressed on, so the next search starts short again.
    const [expandedFor, setExpandedFor] = useState<string | null>(null);
    const { data, error, isLoading, isValidating, mutate } = useSWR<FarmHit[]>(
        search.path,
        (url: string) => apiGet<FarmHit[]>(url),
        { revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false },
    );

    const answer = Array.isArray(data) ? data : [];
    const farms = answer.filter(search.keep);
    const shown = expandedFor === search.path ? farms : farms.slice(0, FIRST);

    return (
        <section aria-labelledby="exchange-farms-heading" className="space-y-tight">
            <Heading level={3} as="h2" id="exchange-farms-heading">
                {t('heading')}
            </Heading>
            {isLoading ? (
                <div aria-busy="true" className="space-y-tight">
                    <Skeleton className="h-14 w-full rounded-lg" />
                    <span className="sr-only">{t('loading')}</span>
                </div>
            ) : error && !data ? (
                <div role="alert" className="space-y-tight text-sm text-content-error">
                    <p>{t('loadError')}</p>
                    <Button variant="secondary" size="sm" loading={isValidating} onClick={() => void mutate()}>
                        {t('retry')}
                    </Button>
                </div>
            ) : farms.length === 0 ? (
                <div className="rounded-lg border border-border-subtle p-3 text-sm text-content-muted">
                    <p>{t('empty')}</p>
                    {publishHref ? (
                        <Link
                            href={publishHref}
                            className="inline-flex min-h-11 items-center text-content-emphasis underline underline-offset-2 md:min-h-0"
                        >
                            {t('publishLink')}
                        </Link>
                    ) : null}
                </div>
            ) : (
                <>
                    <ul className="space-y-tight">
                        {shown.map((farm) => (
                            <li key={farm.handle}>
                                {/* A new tab, as the offer's seller link does: the
                                    page is public and leaves the application. */}
                                <a
                                    href={`/f/${encodeURIComponent(farm.handle)}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="flex min-h-11 items-start gap-compact rounded-lg border border-border-subtle p-3 transition hover:border-border-emphasis"
                                >
                                    <span className="min-w-0 flex-1 break-words">
                                        <span className="block font-medium text-content-emphasis">
                                            {farm.displayName}
                                        </span>
                                        {farm.tagline ? (
                                            <span className="block text-sm text-content-muted">{farm.tagline}</span>
                                        ) : null}
                                        {farm.oblast || farm.crops.length > 0 ? (
                                            <span className="block text-xs text-content-muted">
                                                {[farm.oblast, farm.crops.join(', ')].filter(Boolean).join(' · ')}
                                            </span>
                                        ) : null}
                                    </span>
                                    <ArrowUpRight aria-hidden className="mt-1 size-3.5 shrink-0 text-content-muted" />
                                </a>
                            </li>
                        ))}
                    </ul>
                    {shown.length < farms.length ? (
                        <Button
                            variant="secondary"
                            size="sm"
                            className="w-full"
                            onClick={() => setExpandedFor(search.path)}
                        >
                            {t('showAll', { count: farms.length })}
                        </Button>
                    ) : null}
                </>
            )}
            {/* The directory stops at 50 with no next page, so a full answer
                says how to reach the rest. */}
            {answer.length >= FARM_SEARCH_LIMIT ? (
                <p className="text-xs text-content-muted">{t('partial')}</p>
            ) : null}
        </section>
    );
}
