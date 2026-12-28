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
 * none: `PostingNotice` says why and carries the Join button.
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
import { usePhotoAttach } from '@/components/chat/use-photo-attach';
import { useVoiceNote } from '@/components/chat/use-voice-note';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Heading } from '@/components/ui/typography';
import { apiGet } from '@/lib/api-client';
import {
    channelAttachmentView,
    type AttachmentLabels,
    type ChannelAttachmentWire,
} from '@/lib/channels/attachment-view';

import { useHelpful } from '../channel-helpful';
import { useMentions } from '../channel-mentions';
import { useChannelPostSafety } from '../channel-post-safety';
import { useChannelPostText } from '../channel-post-text';
import {
    ComposerOption, PostingNotice, postingState, questionBadge, useChannelSend, type ChannelDirectoryPage,
} from '../channel-posting';
import { ChannelMuteSwitch } from './ChannelMuteSwitch';
import { DisplayNamePrompt } from './DisplayNamePrompt';
import { PricesTodayStrip } from './PricesTodayStrip';
import { EMPTY_FEED, useMarkChannelRead } from './use-mark-channel-read';
import { useNewestInView } from '@/components/chat/use-newest-in-view';
import { channelDirectoryPath } from '../directory-path';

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
    helpful?: { count: number; mine: boolean };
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
            banned: tChat('attachmentBanned'),
        }),
        [tChat],
    );
    const postText = useChannelPostText();
    const locale = useLocale();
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
    const directory = useSWR<ChannelDirectoryPage<ChannelWire>>(
        channelDirectoryPath(tenantSlug),
        (url: string) => apiGet<ChannelDirectoryPage<ChannelWire>>(url),
    );
    const mutateDir = directory.mutate;
    const channel = directory.data?.channels.find((c) => c.id === channelId);
    // Closed: still read, with its name and its photos, by whoever is in it.
    const closed = directory.data?.closed?.find((c) => c.id === channelId);
    const named = channel ?? closed;

    // The directory shares this key, so what is written here is what it shows.
    const patchChannel = React.useCallback(
        (over: Partial<ChannelWire>, revalidate: boolean) => {
            void mutateDir(
                (cur) => cur && {
                    ...cur,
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
    // An empty page is marked too: a count from before a post was hidden or its
    // author blocked would otherwise stay.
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
    const [asQuestion, setAsQuestion] = React.useState(false);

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
    const channelKnown = directory.data !== undefined;
    const joined = channel?.joined === true || closed !== undefined;
    const banned = named?.banned === true;
    const membership = React.useMemo(
        () => (channelKnown ? { joined, banned } : undefined),
        [channelKnown, joined, banned],
    );
    const posting = postingState(directory, channelId);
    const canPost = posting === 'open';
    const { helpfulFor, ...helpful } = useHelpful({ posts: allPosts, myUserId, canPress: canPost });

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
                ...postText(p),
                attachment: channelAttachmentView(p, membership, attachmentLabels),
                blockable: isBlockable(p),
                badge: questionBadge(p, t),
                helpful: helpfulFor(p),
                // Answers live on the post's own page (#3857). With none yet
                // the same link is the way to give the first one.
                thread:
                    p.replyCount > 0 || (canPost && !p.deleted && !isDeletedHere(p.id))
                        ? {
                            label: p.replyCount > 0 ? t('replyCount', { count: p.replyCount }) : t('reply'),
                            href: `/t/${tenantSlug}/channels/${channelId}/posts/${p.id}`,
                        }
                        : null,
            }));
    }, [
        allPosts, postText, membership, attachmentLabels, isBlockable, isDeletedHere,
        canPost, t, tenantSlug, channelId, helpfulFor,
    ]);

    const sending = useChannelSend(`${feedPath}/posts`, () => {
        setAsQuestion(false);
        return mutate();
    });
    // The farm this is posted AS. The API is person-scoped and carries no slug
    // of its own, so the page's slug is what says which farm the author line
    // should name; the server refuses it unless the caller is an ACTIVE member.
    // One attachment a post: while there is one, the other's button waits.
    const voice = useVoiceNote({ sending: sending.pending, open: canPost });
    const photo = usePhotoAttach({ sending: sending.pending || voice.active });
    const { mentionsFor, clearMentions, ...mentions } = useMentions(channelId, sending.pending);
    const send = async (body: string) => {
        const { file, fail } = voice.file ? voice : photo;
        const sent = await sending.send(
            { body, tenantSlug, ...(asQuestion ? { kind: 'QUESTION' } : {}), ...mentionsFor(body) },
            file ? { path: `${feedPath}/media`, file, fail, voiceMs: voice.durationMs } : undefined,
        );
        // Both: what one of them said went wrong is over as well.
        if (sent) {
            voice.clear();
            photo.clear();
            clearMentions();
        }
        return sent;
    };

    const name = named
        ? (locale === 'bg' ? named.nameBg : named.nameEn)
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
                <PricesTodayStrip tenantSlug={tenantSlug} channelKey={named?.key} />
            </div>

            {/* A failed poll keeps the posts, and the words being typed. */}
            {error && !data ? (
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
                            onToggleHelpful={helpful.onToggleHelpful}
                        />
                    )}
                    {helpful.notice}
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
                            <ComposerOption
                                label={t('asQuestion')}
                                hint={t('asQuestionHint')}
                                checked={asQuestion}
                                onChange={setAsQuestion}
                                disabled={sending.pending}
                                error={sending.error}
                            />
                            {mentions.notice}
                            <MessageComposer
                                handle={mentions.composer}
                                leading={mentions.button}
                                onSend={send}
                                pending={sending.pending || photo.preparing || voice.busy}
                                photo={{
                                    button: <>{photo.button}{voice.button(photo.file !== null || photo.preparing)}</>,
                                    preview: <>{photo.preview}{voice.preview}</>,
                                    ready: photo.file !== null || voice.active,
                                }}
                                placeholder={t('composerPlaceholder')}
                                sendLabel={t('send')}
                            />
                        </div>
                    ) : (
                        <PostingNotice state={posting} channelId={channelId} directory={directory} />
                    )}
                </>
            )}
        </div>
    );
}
