'use client';

/**
 * What a search of the channels found (P9.7, #3857), newest first.
 *
 * Mounted only while something is typed. Every state is the server's own
 * answer: the line above the hits names the channels it says it searched, and
 * nothing is marked inside a hit — the server says WHICH posts match and not
 * where, so a mark here would be a guess.
 */
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import * as React from 'react';
import useSWR from 'swr';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { useDebounce } from '@/components/ui/hooks';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { apiGet } from '@/lib/api-client';
import { makeAuthorLabel, type ChannelAuthor } from '@/lib/channels/author-label';
import { CHANNEL_SEARCH_MIN_LENGTH } from '@/lib/channels/search-limits';
import { useDateFormat } from '@/lib/i18n/use-date-format';

type Scope = 'joined' | 'all';

interface HitWire {
    post: { id: string; body: string; createdAt: string; author: ChannelAuthor | null };
    channelId: string;
    channelNameBg: string;
    channelNameEn: string;
}

interface PageWire {
    hits: HitWire[];
    hasMore: boolean;
    scope: Scope;
}

const PAGE = 20;

export function ChannelSearchResults({ tenantSlug, typed }: { tenantSlug: string; typed: string }) {
    const t = useTranslations('channels.search');
    const [scope, setScope] = React.useState<Scope>('joined');
    const words = useDebounce(typed.trim());
    const tooShort = typed.trim().length < CHANNEL_SEARCH_MIN_LENGTH;
    // LITERAL person-scoped path, as every channel read (#1664).
    const path = `/api/social/channel-search?q=${encodeURIComponent(words)}&scope=${scope}&limit=${PAGE}`;

    return (
        <div className="space-y-default">
            <ToggleGroup
                ariaLabel={t('scopeLabel')}
                options={[
                    { value: 'joined', label: t('joined') },
                    { value: 'all', label: t('all') },
                ]}
                selected={scope}
                selectAction={(next) => setScope(next as Scope)}
                optionClassName="normal-case"
            />
            {tooShort ? (
                <p role="status" className="text-sm text-content-muted">
                    {t('tooShort', { count: CHANNEL_SEARCH_MIN_LENGTH })}
                </p>
            ) : words.length < CHANNEL_SEARCH_MIN_LENGTH ? (
                <Loading />
            ) : (
                // Keyed by the question, so older pages of the last one, and an
                // answer that comes late, cannot land under this one.
                <Hits key={path} path={path} tenantSlug={tenantSlug} />
            )}
        </div>
    );
}

function Loading() {
    const t = useTranslations('channels.search');
    return (
        <div className="space-y-default" aria-busy="true">
            <span role="status" className="sr-only">{t('loading')}</span>
            {[0, 1, 2].map((i) => (
                <Skeleton key={i} className="h-16 w-full rounded-lg" />
            ))}
        </div>
    );
}

function Hits({ path, tenantSlug }: { path: string; tenantSlug: string }) {
    const t = useTranslations('channels.search');
    const tChannels = useTranslations('channels');
    const locale = useLocale();
    const { formatDateTime } = useDateFormat();
    const authorLabel = React.useMemo(
        () => makeAuthorLabel((vars) => tChannels('authorNameAndFarm', vars)),
        [tChannels],
    );
    // Not read again on focus: a first page that moved on would leave a gap
    // before the older pages already below it.
    const { data, error, isValidating, mutate } = useSWR<PageWire>(
        path,
        (url: string) => apiGet<PageWire>(url),
        { revalidateOnFocus: false, revalidateOnReconnect: false, shouldRetryOnError: false },
    );
    const [older, setOlder] = React.useState<{ hits: HitWire[]; hasMore: boolean } | null>(null);
    const [loadingOlder, setLoadingOlder] = React.useState(false);
    const [olderFailed, setOlderFailed] = React.useState(false);

    if (!data) {
        return error && !isValidating ? (
            <ErrorState
                title={t('failedTitle')}
                description={t('failed')}
                retryLabel={t('retry')}
                onRetry={() => void mutate()}
            />
        ) : (
            <Loading />
        );
    }

    const seen = new Set(data.hits.map((h) => h.post.id));
    const hits = [...data.hits, ...(older?.hits ?? []).filter((h) => !seen.has(h.post.id))];
    const hasMore = older ? older.hasMore : data.hasMore;
    const last = hits.at(-1);

    async function loadOlder(from: HitWire) {
        setLoadingOlder(true);
        setOlderFailed(false);
        try {
            const page = await apiGet<PageWire>(
                `${path}&before=${encodeURIComponent(from.post.createdAt)}`
                + `&beforeId=${encodeURIComponent(from.post.id)}`,
            );
            setOlder((prev) => ({ hits: [...(prev?.hits ?? []), ...page.hits], hasMore: page.hasMore }));
        } catch {
            setOlderFailed(true);
        } finally {
            setLoadingOlder(false);
        }
    }

    if (hits.length === 0) {
        return <EmptyState variant="no-results" title={t('nothing')} />;
    }

    return (
        <>
            <p role="status" className="text-xs text-content-muted">
                {data.scope === 'all' ? t('inAll') : t('inJoined')}
            </p>
            <ul className="space-y-default">
                {hits.map(({ post, channelId, channelNameBg, channelNameEn }) => {
                    const author = authorLabel(post.author);
                    return (
                        <li key={post.id}>
                            <Link
                                href={`/t/${tenantSlug}/channels/${channelId}/posts/${post.id}`}
                                className="block min-h-11 rounded-lg border border-border-subtle p-default transition hover:border-border-emphasis"
                            >
                                <span className="flex flex-wrap items-baseline gap-x-compact text-xs text-content-muted">
                                    <span className="font-[560] text-content-emphasis">
                                        {locale === 'bg' ? channelNameBg : channelNameEn}
                                    </span>
                                    {author ? <span>{author}</span> : null}
                                    <span>{formatDateTime(post.createdAt)}</span>
                                </span>
                                <span className="mt-1 line-clamp-6 whitespace-pre-line break-words text-sm text-content-default">
                                    {post.body}
                                </span>
                            </Link>
                        </li>
                    );
                })}
            </ul>
            {olderFailed ? (
                <p role="alert" className="text-center text-sm text-content-error">
                    {t('olderFailed')}
                </p>
            ) : null}
            {hasMore && last ? (
                <div className="text-center">
                    <Button
                        variant="secondary"
                        onClick={() => void loadOlder(last)}
                        disabled={loadingOlder}
                    >
                        {tChannels('loadOlder')}
                    </Button>
                </div>
            ) : null}
        </>
    );
}
