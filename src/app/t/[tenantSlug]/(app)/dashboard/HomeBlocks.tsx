'use client';

/**
 * P10.4 — the four «Начало» blocks on «Табло» (owner ruling 2026-12-21):
 * «Чакат отговор», prices, today on the farm, and active channel threads.
 *
 * One read (`GET /dashboard/home`, `getHomeBlocks`), the same one iOS makes.
 * Each block carries its own `state`, and this component renders each state
 * as what it is:
 *
 *   off          — nothing at all: a flag or module says the block does not
 *                  exist for this person, and a disabled card would advertise
 *                  a feature they do not have (P5.3's rule)
 *   restricted   — the PAST_DUE notice, never an empty list
 *   unavailable  — «could not load», never an empty list
 *   ok + []      — the block's own "nothing here" line
 *
 * Not in the persistent SWR allowlist: the DM block carries another person's
 * words, so the response stays in memory only.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { Card } from '@/components/ui/card';
import { Heading, TextLink } from '@/components/ui/typography';
import { StatusBadge } from '@/components/ui/status-badge';
import { AsyncState } from '@/components/ui/async-state';
import { Skeleton } from '@/components/ui/skeleton';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantHref } from '@/lib/tenant-context-provider';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { CACHE_KEYS } from '@/lib/swr-keys';
import { formatPriceWithCurrency } from '@/components/trends/trends-helpers';
import type { BlockState, HomeBlocks as HomeBlocksPayload } from '@/app-layer/usecases/home-blocks';

const ROW =
    'flex items-baseline justify-between gap-tight text-xs rounded px-1 -mx-1 py-0.5 hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]';

function BlockNotice({ state, empty }: { state: BlockState; empty: string }) {
    const t = useTranslations('homeBlocks');
    const text = state === 'restricted' ? t('restricted') : state === 'unavailable' ? t('unavailable') : empty;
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
    const tTrends = useTranslations('trends');
    const href = useTenantHref();
    const { formatDate, formatDateTime } = useDateFormat();
    const { awaitingAnswer, prices, farmToday, topThreads } = data;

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
                                        <span className="min-w-0 truncate text-content-default">
                                            {i.preview ?? t('awaiting.noPreview')}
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

            <BlockCard
                id="home-prices-heading"
                title={t('prices.title')}
                more={{ href: href('/trends'), label: t('prices.all') }}
            >
                {prices.state === 'ok' && prices.items.length > 0 ? (
                    <ul className="space-y-tight">
                        {prices.items.map((p) => (
                            <li key={p.commodity} className="flex items-baseline justify-between gap-tight text-xs">
                                <span className="text-content-default">{tTrends(`commodities.${p.commodity}`)}</span>
                                <span className="flex items-baseline gap-tight whitespace-nowrap tabular-nums">
                                    <span className="font-medium text-content-emphasis">
                                        {formatPriceWithCurrency(p.pricePerTonne, p.currency)}
                                        {t('prices.perTonne')}
                                    </span>
                                    <span className="text-content-subtle">
                                        {t('prices.asOf', { date: formatDate(p.observedAt) })}
                                    </span>
                                    {p.stale && (
                                        <StatusBadge variant="warning" size="sm">
                                            {t('prices.stale')}
                                        </StatusBadge>
                                    )}
                                </span>
                            </li>
                        ))}
                    </ul>
                ) : (
                    <BlockNotice state={prices.state} empty={t('prices.empty')} />
                )}
                {prices.state === 'ok' && prices.missing.length > 0 && prices.items.length > 0 && (
                    <p className="text-xs text-content-subtle">
                        {t('prices.missing', {
                            crops: prices.missing.map((c) => tTrends(`commodities.${c}`)).join(', '),
                        })}
                    </p>
                )}
            </BlockCard>

            <BlockCard
                id="home-farm-today-heading"
                title={t('farmToday.title')}
                more={{ href: href('/farm-tasks'), label: t('farmToday.allTasks') }}
            >
                {farmToday.state === 'ok' ? (
                    <div className="space-y-default">
                        <p className="text-xs text-content-muted">
                            {t('farmToday.taskCounts', {
                                dueToday: farmToday.tasks.dueToday,
                                overdue: farmToday.tasks.overdue,
                            })}
                        </p>
                        {farmToday.tasks.items.length > 0 ? (
                            <ul className="space-y-tight">
                                {farmToday.tasks.items.map((task) => (
                                    <li key={task.id}>
                                        <Link href={href(`/farm-tasks/${task.id}`)} className={ROW}>
                                            <span className="min-w-0 truncate font-medium text-content-default">
                                                {task.title}
                                            </span>
                                            {task.overdue ? (
                                                <StatusBadge variant="error" size="sm">
                                                    {t('farmToday.overdue')}
                                                </StatusBadge>
                                            ) : (
                                                <span className="whitespace-nowrap text-content-subtle">
                                                    {t('farmToday.dueToday')}
                                                </span>
                                            )}
                                        </Link>
                                    </li>
                                ))}
                            </ul>
                        ) : (
                            <p className="text-xs text-content-subtle">{t('farmToday.noTasks')}</p>
                        )}
                        {farmToday.journal.state !== 'off' && (
                            <p className="text-xs text-content-muted">
                                <Link href={href('/journal')} className="hover:underline">
                                    {t('farmToday.journalCount', { count: farmToday.journal.count })}
                                </Link>
                            </p>
                        )}
                    </div>
                ) : (
                    <BlockNotice state={farmToday.state} empty={t('farmToday.noTasks')} />
                )}
            </BlockCard>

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
            {(d) => (d && d.prices ? <HomeBlocksView data={d} /> : null)}
        </AsyncState>
    );
}
