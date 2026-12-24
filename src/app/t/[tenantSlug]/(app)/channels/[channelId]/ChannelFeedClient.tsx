'use client';

/**
 * One channel's feed, read and written (P9.5, #2939).
 *
 * Composed from P8.3's primitives — `MessageTimeline`, `MessageComposer` — so
 * day grouping, bubble grouping and the keyboard inset arrive without this
 * file knowing about any of them. #2939's first exit criterion is that there
 * is no second timeline implementation, and `buildTimelineRows` is reused
 * rather than re-derived.
 *
 * ## The feed is newest-first and the timeline is oldest-first
 *
 * `readChannelFeed` orders `createdAt desc` because a reader wants what is
 * new; `MessageTimeline` takes `messages` oldest-first because a conversation
 * reads downward. So the adapter REVERSES, and that is the one place the two
 * orders meet. Reversing anywhere else — in the usecase, or by asking the API
 * for ascending order — would change what `before` means for paging and break
 * the keyset.
 *
 * ## Paging up, and the anchoring it needs (#2826)
 *
 * A channel feed is the other surface that grows at the TOP, which is where
 * `<VirtualizedList>`'s rule 4 runs out: react-window v2 keys its measurement
 * cache by INDEX and v2 removed `itemKey`, so prepending a page of older posts
 * re-points every cached height at a different post and the estimated extent
 * above the reader is wrong until it has been scrolled through.
 *
 * So the policy is the same as the DM screen's and is deliberately a COPY of
 * the decision rather than of the code: capture the anchor BEFORE the fetch,
 * restore in a layout effect after the commit that adds the rows. It lives
 * here rather than in the primitive because only the page knows a prepend is
 * happening — a timeline that anchored on every render would impose one policy
 * on every future consumer.
 *
 * ## Posting is gated by MEMBERSHIP, and the composer says so rather than failing
 *
 * `channel_post_insert`'s WITH CHECK enforces author-is-caller, membership
 * exists, and not banned — in the DATABASE. A non-member who posts gets a
 * refusal, so offering a composer that cannot succeed is worse than offering
 * none: the directory's Join button is the way in, and this screen names it.
 *
 * ## A hidden post is a ROW, not an absence
 *
 * The feed returns a removed, auto-hidden or retracted post with
 * `deleted: true` and an EMPTY body rather than omitting it, so a reply above
 * it does not dangle. `TimelineMessage.deleted` carries that: a channel post
 * has no deletion TIMESTAMP to give, because the three removal columns are
 * collapsed into one boolean precisely so a reader cannot tell a moderator's
 * act from the author's.
 */
import Link from 'next/link';
import { useLocale, useTranslations } from 'next-intl';
import * as React from 'react';
import useSWR from 'swr';

import { MessageComposer } from '@/components/chat/message-composer';
import {
    MessageTimeline,
    type MessageTimelineHandle,
    type TimelineAnchor,
    type TimelineMessage,
} from '@/components/chat/message-timeline';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Heading } from '@/components/ui/typography';
import { apiGet, apiPost } from '@/lib/api-client';
import { makeAuthorLabel } from '@/lib/channels/author-label';
import { commodityLabel } from '@/lib/market/commodity-label';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { cardOpenHref, composeCardText, type CardCopy } from '@/lib/channels/card-text';
import {
    channelAttachmentView,
    type AttachmentLabels,
    type ChannelAttachmentWire,
} from '@/lib/channels/attachment-view';

import { useChannelPostSafety } from '../channel-post-safety';
import { ChannelMuteSwitch } from './ChannelMuteSwitch';
import { DisplayNamePrompt } from './DisplayNamePrompt';
import { EMPTY_FEED, useMarkChannelRead } from './use-mark-channel-read';
import { useNewestInView } from './use-newest-in-view';

interface PostWire {
    id: string;
    authorUserId: string;
    /**
     * Name and farm (#2989), or null on a hidden post — the server suppresses
     * attribution rather than naming somebody above content nobody can read.
     * Both halves are independently absent: no published display name, no
     * recorded farm, or neither.
     */
    author: { displayName: string | null; farmName: string | null } | null;
    body: string;
    kind: string;
    createdAt: string;
    deleted: boolean;
    resolvedAt: string | null;
    replyCount: number;
    /**
     * P9.4's machine-written card, or null for a post somebody wrote.
     *
     * The FACTS only — the framing copy is composed here, from
     * `channels.card.*`, because one channel is read in both languages and a
     * sentence composed when the card was generated would pick a language for
     * every future reader.
     */
    card: { kind: string; payload: Record<string, unknown> | null; unavailable?: boolean } | null;
    /**
     * P9.6's photograph or voice note — metadata only; the bytes come from the
     * membership-checked egress route. Null on text-only and hidden posts.
     */
    attachment?: ChannelAttachmentWire | null;
}

interface FeedWire {
    posts: PostWire[];
    hasMore: boolean;
}

interface ChannelWire {
    id: string;
    key: string;
    nameBg: string;
    nameEn: string;
    joined: boolean;
    banned: boolean;
    slowModeSeconds: number;
    /** Null on a channel the caller has not joined. */
    muted: boolean | null;
    unreadCount: number | null;
}

export function ChannelFeedClient({
    tenantSlug,
    channelId,
    myUserId,
    personBlocksEnabled = false,
}: {
    tenantSlug: string;
    channelId: string;
    myUserId: string;
    /** `social.person-blocks`, resolved on the server page. */
    personBlocksEnabled?: boolean;
}) {
    const t = useTranslations('channels');
    const tChat = useTranslations('chat');
    const attachmentLabels: AttachmentLabels = React.useMemo(
        () => ({
            photo: tChat('photoAttachment'),
            voice: tChat('voiceAttachment'),
            membersOnly: tChat('attachmentMembersOnly'),
        }),
        [tChat],
    );
    // The SAME namespace the exchange resolves commodity names from, so a
    // crop is called one thing across the product.
    const tCommodity = useTranslations('trends.commodities');
    // Bound once: `t` is stable for a locale, and rebuilding this inside the
    // mapping would make a new function per render for no reason.
    const authorLabel = React.useMemo(
        () => makeAuthorLabel((vars) => t('authorNameAndFarm', vars)),
        [t],
    );
    const locale = useLocale();
    // Bound ONCE: `t` is stable for a locale, and rebuilding this inside the
    // mapping would make a new object per render for no reason.
    const { formatDate } = useDateFormat();
    const cardCopy: CardCopy = React.useMemo(
        () => ({
            newsHeading: t('card.news.heading'),
            newsSource: (vars) => t('card.news.source', vars),
            listingHeading: t('card.listing.heading'),
            listingLine: (vars) => t('card.listing.line', vars),
            listingLineWithPrice: (vars) => t('card.listing.withPrice', vars),
            listingUnavailable: t('card.listing.unavailable'),
            schemeHeading: t('card.scheme.heading'),
            schemeDeadline: (vars) => t('card.scheme.deadline', vars),
            eventHeading: t('card.event.heading'),
            eventWhen: (vars) => t('card.event.when', vars),
            /*
             * The two conversions the composer cannot do itself.
             *
             * A LISTING payload carries `commodity: "wheat"` and a SCHEME
             * payload a day key — facts, deliberately, because a channel is
             * read in both languages and a sentence composed at generation
             * time would pick one for every future reader. Resolving them
             * needs `t` and a locale, which exist HERE and nowhere in
             * `card-text.ts`.
             */
            commodityName: (slug) => commodityLabel(tCommodity, slug),
            dayLabel: (iso) => formatDate(iso),
        }),
        [t, tCommodity, formatDate],
    );

    // LITERAL person-scoped paths — channel policies key on `app.user_id`.
    const feedPath = `/api/social/channels/${encodeURIComponent(channelId)}`;
    const { data, error, isLoading, isValidating, mutate } = useSWR<FeedWire>(
        feedPath,
        (url: string) => apiGet<FeedWire>(url),
        { refreshInterval: 30_000 },
    );

    // The directory read, for this channel's name and the caller's membership.
    // A second request rather than a field on the feed: `readChannelFeed`
    // returns posts, and widening it to carry membership would make every
    // poll re-read a row that changes when the person presses a button.
    const { data: dir, mutate: mutateDir } = useSWR<{ channels: ChannelWire[] }>(
        '/api/social/channels',
        (url: string) => apiGet<{ channels: ChannelWire[] }>(url),
    );
    const channel = dir?.channels.find((c) => c.id === channelId);

    // The directory shares this key, so what is written here is what it shows.
    const patchChannel = React.useCallback(
        (over: Partial<ChannelWire>, revalidate: boolean) => {
            void mutateDir(
                (cur) => cur && {
                    channels: cur.channels.map((c) => (c.id === channelId ? { ...c, ...over } : c)),
                },
                { revalidate },
            );
        },
        [mutateDir, channelId],
    );
    const onRead = React.useCallback(() => patchChannel({ unreadCount: 0 }, false), [patchChannel]);
    const [newestEnd, setNewestEnd] = React.useState<HTMLElement | null>(null);
    const newestInView = useNewestInView(newestEnd);
    // An empty page is marked too: the count takes in posts it leaves out, by
    // people the reader blocked, and nothing else would ever clear it.
    const newest = data && !error && channel?.joined && !channel.banned
        ? data.posts[0]?.createdAt ?? EMPTY_FEED
        : null;
    const refresh = React.useCallback(() => void mutate(), [mutate]);
    useMarkChannelRead({
        channelId,
        newest,
        inView: newestInView || newest === EMPTY_FEED,
        reading: isValidating,
        refresh,
        onRead,
    });

    const [older, setOlder] = React.useState<{
        for: string;
        rows: PostWire[];
        cursor: string | null;
        hasMore: boolean;
    } | null>(null);
    const [loadingOlder, setLoadingOlder] = React.useState(false);
    const [posting, setPosting] = React.useState(false);

    // State adjusted during render, not a ref: `react-hooks/refs` refuses a
    // ref written during render, because a discarded-and-replayed render would
    // keep the write. The DM screen carries the same note.
    if (older && older.for !== channelId) setOlder(null);

    const sameChannel = Boolean(older && older.for === channelId);
    const oldest = sameChannel && older!.rows.length > 0
        ? older!.rows[older!.rows.length - 1]!
        : data?.posts[data.posts.length - 1];
    const hasMore = sameChannel ? older!.hasMore : (data?.hasMore ?? false);

    const timeline = React.useRef<MessageTimelineHandle | null>(null);
    const pendingAnchor = React.useRef<TimelineAnchor | null>(null);

    const loadOlder = React.useCallback(async () => {
        if (!data || !oldest || loadingOlder || !hasMore) return;
        // CAPTURED BEFORE THE FETCH: between the two the reader may scroll, and
        // an anchor read after the await would record where they ended up
        // rather than where the prepend has to put them back.
        pendingAnchor.current = timeline.current?.anchor() ?? null;
        setLoadingOlder(true);
        try {
            const page = await apiGet<FeedWire>(
                `${feedPath}?before=${encodeURIComponent(oldest.createdAt)}`
                + `&beforeId=${encodeURIComponent(oldest.id)}`,
            );
            setOlder((prev) => {
                const kept = prev && prev.for === channelId ? prev.rows : [];
                // DEDUPED BY ID. The newest page is a moving window, so a page
                // boundary can overlap — and a duplicate row would get a
                // duplicate React key and an anchor matching two elements.
                const seen = new Set(kept.map((p) => p.id));
                const fresh = page.posts.filter((p) => !seen.has(p.id));
                return {
                    for: channelId,
                    // Both halves stay NEWEST-first here; the adapter reverses
                    // once, at the end.
                    rows: [...kept, ...fresh],
                    cursor: null,
                    hasMore: page.hasMore,
                };
            });
        } catch {
            // A failed page must not leave the anchor set: it would restore on
            // some later commit and move the reader for no visible reason.
            pendingAnchor.current = null;
        } finally {
            setLoadingOlder(false);
        }
    }, [data, oldest, loadingOlder, hasMore, feedPath, channelId]);

    /**
     * Restore AFTER the commit that added the rows and BEFORE paint.
     *
     * `useLayoutEffect`, not `useEffect`: an effect runs after paint, so the
     * reader would see one frame at the wrong position — the jump this is
     * about.
     */
    React.useLayoutEffect(() => {
        if (!pendingAnchor.current) return;
        timeline.current?.restore(pendingAnchor.current);
        pendingAnchor.current = null;
    }, [older]);

    /**
     * A card's label and body, or a person's author line.
     *
     * Composed HERE and not on the server: the server sends facts, the reader
     * picks the language. `composeCardText` is shared with any other surface
     * that renders a card so the two cannot word it differently.
     */
    const cardOrAuthor = React.useCallback(
        (
            p: PostWire,
        ): {
            senderLabel: string | null;
            body: string;
            action?: { label: string; href: string } | null;
        } => {
            if (!p.card) return { senderLabel: authorLabel(p.author), body: p.body };
            const composed = composeCardText(p.card, cardCopy);
            /*
             * The card's own link, where it has one (#3063).
             *
             * `url` was contract-only on the web until now: returned by the
             * API, consumed by agrent-ios, and not clickable here — so a
             * farmer could read a headline in the feed and had no way to open
             * it, while «За Вас» offered exactly that.
             *
             * Read off `card.payload.url` — the wire shape is
             * `{ kind, payload }` with the payload untyped
             * (`Record<string, unknown>`), so the `typeof` guard below is
             * doing real work rather than defending against a nullable field.
             * The typecheck caught the first version reaching for
             * `card.url`. And
             * guarded on being a non-empty string rather than merely present:
             * a `url` of `''` would render a link to the current page, which
             * is worse than no link because it looks like it failed.
             *
             * Only `http(s)`. The payload is machine-written from a source we
             * publish, so this is not an XSS remedy — React 19 rewrites a
             * `javascript:` href and the CSP carries no `unsafe-inline`. It is
             * a contract narrowing for the same reason `httpsUrl()` exists:
             * the field's purpose is a news article, and anything else in it
             * is a fact about the data being wrong, not something to render.
             */
            const href = cardOpenHref(p.card.payload);
            const action = composed && href ? { label: t('card.open'), href } : null;
            // An UNKNOWN card kind falls back to the body the server sent,
            // which is the headline as plain text. A client one release behind
            // the server must render something a person can read rather than
            // an empty bubble — the `StreamEventKind` rule, where an unknown
            // value is visibly ignored instead of silently dropped.
            //
            // The action rides the composed branch only: a fallback body is a
            // kind this client does not understand, so it does not know that
            // the payload's `url` is the thing to open.
            return composed ? { ...composed, action } : { senderLabel: null, body: p.body };
        },
        [authorLabel, cardCopy, t],
    );

    const allPosts: PostWire[] = React.useMemo(
        () => [
            ...(data?.posts ?? []),
            ...(sameChannel ? older!.rows.filter(
                (p) => !(data?.posts ?? []).some((q) => q.id === p.id),
            ) : []),
        ],
        [data, older, sameChannel],
    );

    // Reporting and blocking — the rules live in the hook, shared with the
    // permalink/thread page.
    const safety = useChannelPostSafety({
        posts: allPosts,
        myUserId,
        personBlocksEnabled,
        // The blocked person's posts leave this feed in the QUERY
        // (`blockedByMe`), so the loaded older pages are stale too: drop them
        // and refetch rather than filter here, which would be a second
        // spelling of the server's rule.
        onBlocked: () => {
            setOlder(null);
            void mutate();
        },
        onDeleted: () => { void mutate(); },
    });
    const { isBlockable, isDeletedHere } = safety;
    const channelKnown = Boolean(channel);
    const joined = channel?.joined === true;
    const banned = channel?.banned === true;
    const membership = React.useMemo(
        () => (channelKnown ? { joined, banned } : undefined),
        [channelKnown, joined, banned],
    );

    const messages: TimelineMessage[] = React.useMemo(() => {
        const newestFirst = allPosts;
        // ONE reversal, here. See the header: the API is newest-first and the
        // timeline is oldest-first, and this is where the two orders meet.
        return newestFirst
            .slice()
            .reverse()
            .map((p) => ({
                id: p.id,
                senderUserId: p.authorUserId,
                createdAt: p.createdAt,
                // The BOOLEAN, not a fabricated date. A channel post has no
                // deletion timestamp: the three removal columns are collapsed
                // so a reader cannot tell a moderator's act from the author's.
                deleted: p.deleted || isDeletedHere(p.id),
                // PER MESSAGE, not per sender — one person can have posted
                // here as two farms, and the farm was recorded at write time
                // precisely so the older post keeps the older farm.
                //
                // A CARD has no author line: it is the platform's, not a
                // person's, so the heading takes that slot. `author` is
                // already null on it from the server (no `PersonProfile`, no
                // `authorTenantId`), so this is the label the reader sees
                // rather than an override of one.
                ...cardOrAuthor(p),
                attachment: channelAttachmentView(p, membership, attachmentLabels),
                blockable: isBlockable(p),
            }));
    }, [allPosts, cardOrAuthor, membership, attachmentLabels, isBlockable, isDeletedHere]);


    const canPost = channel?.joined === true && channel?.banned !== true;

    const send = React.useCallback(
        async (body: string) => {
            setPosting(true);
            try {
                // The farm this is posted AS. The API is person-scoped and
                // carries no slug of its own, so the page's slug is what says
                // which farm the author line should name; the server refuses
                // it unless the caller is an ACTIVE member.
                await apiPost(`${feedPath}/posts`, { body, tenantSlug });
                await mutate();
                return true;
            } catch {
                // RETURN FALSE TO KEEP THE TEXT. The composer clears on
                // anything that is not `false`, and its own docblock records
                // what that cost: the text used to be cleared unconditionally
                // and synchronously, so a failed send lost the operator's
                // words. A channel post can fail for reasons the operator can
                // act on — slow mode, a ban, a refused mention — so losing it
                // here would be worse than on a DM.
                return false;
            } finally {
                setPosting(false);
            }
        },
        [feedPath, mutate, tenantSlug],
    );

    const name = channel
        ? (locale === 'bg' ? channel.nameBg : channel.nameEn)
        : '';

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="shrink-0 space-y-tight pb-default">
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` },
                        { label: t('breadcrumbCurrent'), href: `/t/${tenantSlug}/channels` },
                        { label: name || t('breadcrumbChannel') },
                    ]}
                />
                <Heading level={1}>{name || t('title')}</Heading>
                {channel?.joined && !channel.banned && typeof channel.muted === 'boolean' ? (
                    <ChannelMuteSwitch
                        channelId={channelId}
                        muted={channel.muted}
                        onChanged={(muted) => patchChannel({ muted }, true)}
                        onFailed={() => void mutateDir()}
                    />
                ) : null}
            </div>

            {error ? (
                <ErrorState description={t('loadError')} onRetry={() => void mutate()} />
            ) : isLoading && messages.length === 0 ? (
                <div className="space-y-default" aria-busy="true">
                    {[0, 1, 2].map((i) => (
                        <Skeleton key={i} className="h-12 w-full rounded-lg" />
                    ))}
                </div>
            ) : (
                <>
                    {hasMore ? (
                        <div className="shrink-0 pb-default text-center">
                            <Button
                                variant="secondary"
                                onClick={() => void loadOlder()}
                                disabled={loadingOlder}
                            >
                                {t('loadOlder')}
                            </Button>
                        </div>
                    ) : null}
                    {messages.length === 0 ? (
                        <EmptyState variant="no-records" title={t('feedEmpty')} />
                    ) : (
                        <MessageTimeline
                            ref={timeline}
                            messages={messages}
                            myUserId={myUserId}
                            className="min-h-0 flex-1"
                            newestEndRef={setNewestEnd}
                            {...safety.timelineProps}
                        />
                    )}
                    {safety.dialogs}
                    {canPost ? (
                        <div className="shrink-0 space-y-default pt-default">
                            {/*
                              * Above the composer, and only while there is
                              * nothing to show in the author line — see the
                              * component. It renders null once a name exists,
                              * so it cannot become furniture.
                              */}
                            <DisplayNamePrompt
                                userId={myUserId}
                                onSaved={() => void mutate()}
                            />
                            <MessageComposer
                                onSend={send}
                                pending={posting}
                                placeholder={t('composerPlaceholder')}
                                sendLabel={t('send')}
                            />
                        </div>
                    ) : (
                        /*
                         * NAMED, not a disabled composer. The database refuses
                         * a non-member's post, so a composer here could only
                         * fail — and the way in is the directory's Join
                         * button, which this says out loud.
                         */
                        <div className="shrink-0 pt-default text-xs text-content-muted">
                            {channel?.banned ? t('bannedHere') : t('joinToPost')}{' '}
                            <Link
                                href={`/t/${tenantSlug}/channels`}
                                className="underline"
                            >
                                {t('title')}
                            </Link>
                        </div>
                    )}
                </>
            )}
        </div>
    );
}
