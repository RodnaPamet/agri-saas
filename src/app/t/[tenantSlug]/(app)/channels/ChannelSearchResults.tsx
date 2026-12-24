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
import useSWRInfinite from 'swr/infinite';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup } from '@/components/ui/toggle-group';
import { apiGet } from '@/lib/api-client';
import { makeAuthorLabel, type ChannelAuthor } from '@/lib/channels/author-label';
import { CHANNEL_SEARCH_MIN_LENGTH } from '@/lib/channels/search-limits';
import { useDateFormat } from '@/lib/i18n/use-date-format';

export type ChannelSearchScope = 'joined' | 'all';

interface HitWire {
    post: { id: string; body: string; createdAt: string; author: ChannelAuthor | null };
    channelId: string;
    channelNameBg: string;
    channelNameEn: string;
}

interface PageWire {
    hits: HitWire[];
    hasMore: boolean;
    scope: ChannelSearchScope;
}

const PAGE = 20;

export function ChannelSearchResults({
    tenantSlug,
    typed,
    words,
    scope,
    onScope,
}: {
    tenantSlug: string;
    typed: string;
    /** `typed` once the typing has stopped: what is asked for. */
    words: string;
    scope: ChannelSearchScope;
    onScope: (scope: ChannelSearchScope) => void;
}) {
    const t = useTranslations('channels.search');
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
                selectAction={(next) => onScope(next as ChannelSearchScope)}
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
    // Its pages are kept while a post is open, so Back finds as many of them.
    // All are read again then: a post taken down since must not stay.
    const { data, error, isValidating, mutate, size, setSize } = useSWRInfinite<PageWire>(
        (index, previous: PageWire | null) => {
            if (index === 0) return path;
            const from = previous?.hasMore ? previous.hits.at(-1) : undefined;
            return from
                ? `${path}&before=${encodeURIComponent(from.post.createdAt)}`
                    + `&beforeId=${encodeURIComponent(from.post.id)}`
                : null;
        },
        (url: string) => apiGet<PageWire>(url),
        {
            revalidateOnMount: true,
            revalidateFirstPage: false,
            revalidateOnFocus: false,
            revalidateOnReconnect: false,
            shouldRetryOnError: false,
        },
    );
    const first = data?.[0];
    const lastPage = data?.at(-1);

    if (!data || !first || !lastPage) {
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

    const hits = [...new Map(
        data.flatMap((page) => page.hits).map((h) => [h.post.id, h] as const),
    ).values()];
    const loadingOlder = isValidating && size > data.length;
    const olderFailed = error !== undefined && !isValidating && size > data.length;

    if (hits.length === 0) {
        return (
            <div role="status">
                <EmptyState variant="no-results" title={t('nothing')} />
            </div>
        );
    }

    return (
        <>
            <p role="status" className="text-xs text-content-muted">
                {first.scope === 'all' ? t('inAll') : t('inJoined')}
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
            {lastPage.hasMore ? (
                <div className="text-center">
                    <Button
                        variant="secondary"
                        onClick={() => void setSize(data.length + 1)}
                        disabled={loadingOlder}
                    >
                        {tChannels('loadOlder')}
                    </Button>
                </div>
            ) : null}
        </>
    );
}
