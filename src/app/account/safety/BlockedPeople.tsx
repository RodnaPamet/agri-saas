'use client';

/**
 * «Блокирани» — the people the reader has blocked, with «Отблокирай» (#3849).
 *
 * The list existed at `GET /api/social/blocks` with no web caller, so a block
 * made in a channel, where the person's posts then disappear, could not be
 * lifted from the web at all.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { BlockPersonDialog } from '@/components/trust-safety/BlockPersonButton';
import { useOwnBlocks } from '@/components/trust-safety/use-own-blocks';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Explained } from '@/components/ui/explained';
import { Heading } from '@/components/ui/typography';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export function BlockedPeople() {
    const t = useTranslations('account.safety.blocked');
    const { formatDate } = useDateFormat();
    const { blocks, error, refresh } = useOwnBlocks(true);
    const [lifting, setLifting] = React.useState<string | null>(null);

    return (
        <section className="space-y-default" aria-labelledby="blocked-people">
            <Explained title={<Heading level={3} id="blocked-people">{t('title')}</Heading>} name={t('title')}>
                {t('intro')}
            </Explained>

            {blocks ? (
                blocks.length === 0 ? (
                    <EmptyState title={t('empty')} />
                ) : (
                    <ul className="space-y-default">
                        {blocks.map((b) => (
                            <li
                                key={b.blockedUserId}
                                className="flex flex-wrap items-center justify-between gap-default rounded-lg border border-border-subtle p-3 text-sm"
                            >
                                <div className="min-w-0">
                                    {/* Only a name they chose to publish, so somebody
                                        without one is told apart by the date. */}
                                    <p className="break-words font-[560] text-content-emphasis">
                                        {b.name ?? t('noName')}
                                    </p>
                                    <p className="text-xs text-content-muted">
                                        {t('since', { date: formatDate(b.createdAt) })}
                                    </p>
                                </div>
                                <Button variant="secondary" onClick={() => setLifting(b.blockedUserId)}>
                                    {t('unblock')}
                                </Button>
                            </li>
                        ))}
                    </ul>
                )
            ) : error ? (
                <ErrorState description={t('loadFailed')} onRetry={refresh} />
            ) : (
                <Skeleton className="h-12 w-full rounded-lg" />
            )}

            {lifting ? (
                <BlockPersonDialog
                    open
                    setOpen={(open) => { if (!open) setLifting(null); }}
                    blockedUserId={lifting}
                    blocked
                    onChanged={refresh}
                />
            ) : null}
        </section>
    );
}
