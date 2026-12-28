'use client';

/**
 * P10.4 — the two person blocks on «Табло» (owner rulings 2026-12-21 and
 * 2026-12-22): «Чакат отговор» and «Активни теми». Prices and today's farm
 * work are NOT here — «Табло» already shows them (`MarketTrendsWidget`,
 * `MyFarmTasksCard`, `RecentJournalCard`), and a second copy could disagree.
 *
 * One read (`GET /dashboard/home`, `getHomeBlocks`), the same one iOS makes.
 * Each block carries its own `state`, and this component renders each state
 * as what it is:
 *
 *   off          — nothing at all: a flag says the block does not exist for
 *                  this person, and a disabled card would advertise a feature
 *                  they do not have (P5.3's rule)
 *   unavailable  — «could not load», never an empty list
 *   ok + []      — the block's own "nothing here" line
 *
 * Not in the persistent SWR allowlist: the DM block carries another person's
 * words, so the response stays in memory only.
 */
import Link from 'next/link';
import { useMemo } from 'react';
import { useTranslations } from 'next-intl';

import { Card } from '@/components/ui/card';
import { Heading, TextLink } from '@/components/ui/typography';
import { AsyncState } from '@/components/ui/async-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { CACHE_KEYS } from '@/lib/swr-keys';
import { makeAuthorLabel } from '@/lib/channels/author-label';
import type { BlockState, HomeBlocks as HomeBlocksPayload } from '@/app-layer/usecases/home-blocks';

const ROW =
    'flex items-baseline justify-between gap-tight text-xs rounded px-1 -mx-1 py-0.5 hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]';

function BlockNotice({ state, empty }: { state: BlockState; empty: string }) {
    const t = useTranslations('homeBlocks');
    const text = state === 'unavailable' ? t('unavailable') : empty;
    return <p className="text-xs text-content-subtle">{text}</p>;
}

function BlockCard({
    id,
    title,
    more,
    children,
}: {
    id: string;
    title: string;
    more?: { href: string; label: string };
    children: React.ReactNode;
}) {
    return (
        <Card>
            <section aria-labelledby={id} className="space-y-default">
                <div className="flex items-baseline justify-between gap-tight">
                    <Heading level={3} id={id}>
                        {title}
                    </Heading>
                    {more && (
                        <TextLink href={more.href} tone="muted" className="text-xs">
                            {more.label}
                        </TextLink>
                    )}
                </div>
                {children}
            </section>
        </Card>
    );
}

export function HomeBlocksView({ data }: { data: HomeBlocksPayload }) {
    const t = useTranslations('homeBlocks');
    const href = useTenantHref();
    const { formatDateTime } = useDateFormat();
    // WHO is waiting, spelled as everywhere else a person is named: «name,
    // farm», the one that is present, else the neutral label (#3772).
    const tChannels = useTranslations('channels');
    const tDm = useTranslations('chat');
    const personLabel = useMemo(
        () => makeAuthorLabel((vars) => tChannels('authorNameAndFarm', vars)),
        [tChannels],
    );
    const { awaitingAnswer, topThreads } = data;
    // Both blocks off: no empty grid on the dashboard's first screen.
    if (awaitingAnswer.state === 'off' && topThreads.state === 'off') return null;

    return (
        <div className="grid grid-cols-1 gap-default md:grid-cols-2" data-testid="home-blocks">
            {awaitingAnswer.state !== 'off' && (
                <BlockCard
                    id="home-awaiting-heading"
                    title={t('awaiting.title')}
                    more={{ href: href('/exchange/threads'), label: t('awaiting.all') }}
                >
                    {awaitingAnswer.state === 'ok' && awaitingAnswer.items.length > 0 ? (
                        <ul className="space-y-tight">
                            {awaitingAnswer.items.map((i) => (
                                <li key={i.conversationId}>
                                    <Link href={href(`/exchange/threads/dm/${i.conversationId}`)} className={ROW}>
                                        <span className="min-w-0">
                                            <span className="block truncate font-medium text-content-emphasis">
                                                {personLabel(i.from ?? null) ?? tDm('personUnknown')}
                                            </span>
                                            <span className="block truncate text-content-default">
                                                {i.preview
                                                    || (i.newestDeleted ? t('awaiting.noPreview') : tDm('photoAttachment'))}
                                            </span>
                                        </span>
                                        <span className="whitespace-nowrap text-content-subtle">
                                            {formatDateTime(i.lastMessageAt)}
                                        </span>
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <BlockNotice state={awaitingAnswer.state} empty={t('awaiting.empty')} />
                    )}
                    {awaitingAnswer.truncated && (
                        <p className="text-xs text-content-subtle">{t('awaiting.truncated')}</p>
                    )}
                </BlockCard>
            )}

            {topThreads.state !== 'off' && (
                <BlockCard
                    id="home-threads-heading"
                    title={t('threads.title')}
                    more={{ href: href('/channels'), label: t('threads.all') }}
                >
                    {topThreads.state === 'ok' && topThreads.items.length > 0 ? (
                        <ul className="space-y-tight">
                            {topThreads.items.map((th) => (
                                <li key={th.postId}>
                                    <Link href={href(`/channels/${th.channelId}/posts/${th.postId}`)} className={ROW}>
                                        <span className="min-w-0 truncate text-content-default">
                                            {th.body || t('threads.noText')}
                                        </span>
                                        <span className="whitespace-nowrap text-content-subtle">
                                            {t('threads.replies', { count: th.replyCount })}
                                        </span>
                                    </Link>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <BlockNotice state={topThreads.state} empty={t('threads.empty')} />
                    )}
                </BlockCard>
            )}
        </div>
    );
}

export default function HomeBlocks() {
    const { data, error, isLoading, mutate } = useTenantSWR<HomeBlocksPayload>(CACHE_KEYS.dashboard.homeBlocks());
    return (
        <AsyncState
            data={data}
            error={error}
            isLoading={isLoading}
            onRetry={() => void mutate()}
            skeleton={<Skeleton className="h-40 w-full" />}
        >
            {/* An unexpected body (an older server, a null) renders nothing
                rather than throwing on the dashboard's first screen. */}
            {(d) => (d && d.awaitingAnswer && d.topThreads ? <HomeBlocksView data={d} /> : null)}
        </AsyncState>
    );
}
