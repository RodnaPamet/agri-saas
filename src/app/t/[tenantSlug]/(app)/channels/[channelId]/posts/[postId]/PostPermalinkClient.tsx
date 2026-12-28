'use client';

/**
 * One post and its thread, reached by a link (#3030).
 *
 * ## It is the SAME timeline, deliberately
 *
 * `MessageTimeline` renders the post and its replies, so day grouping, bubble
 * grouping, the removal collapse and the author line all arrive from P8.3's
 * primitives rather than being spelled a second time here. #2939's exit
 * criterion — no second timeline implementation — covers this page too, and
 * the author line and a card's words are the feed's own (`channel-post-text`): a post's
 * attribution is a disclosure rule, and two spellings of one is how #2961's
 * removal collapse came to serve what the other read path hid.
 *
 * ## Oldest-first with NO reversal, which is the opposite of the feed
 *
 * The feed reverses once, because `readChannelFeed` is newest-first (a reader
 * wants what is new) while a timeline reads downward. A THREAD is already
 * oldest-first — `…/replies` pages on `after` for exactly that reason — so
 * there is nothing to reverse, and reversing "for consistency" would put the
 * answers above the question.
 *
 * ## A reply links UP rather than rendering its parent
 *
 * A push for a reply names the REPLY, so a permalink to one is a legitimate
 * thing to hold, and `readPost` accepts it. Threads are one level deep
 * (P9.3b), so a reply has no replies of its own and the page would otherwise
 * show a single bubble with no context. It offers the parent's permalink
 * instead of fetching and rendering it: one more read on every reply link, to
 * show content the reader can reach in one tap, is a cost paid on every
 * notification for a context most readers already have.
 *
 * ## Answering happens here (#3857)
 *
 * Who may write, the sending and the refusals are `channel-posting`'s, shared
 * with the feed. No composer under a reply (threads are one level deep) or
 * under a post that is gone: the server refuses both.
 */
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import useSWR from 'swr';

import { MessageComposer } from '@/components/chat/message-composer';
import {
    MessageTimeline,
    type TimelineMessage,
} from '@/components/chat/message-timeline';
import { MessageFarmButton } from '@/components/messaging/MessageFarmButton';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { Button } from '@/components/ui/button';
import { ErrorState } from '@/components/ui/error-state';
import { Skeleton } from '@/components/ui/skeleton';
import { Heading } from '@/components/ui/typography';
import { apiGet, apiPut } from '@/lib/api-client';
import type { ChannelAuthor } from '@/lib/channels/author-label';
import {
    channelAttachmentView,
    type AttachmentLabels,
    type ChannelAttachmentWire,
} from '@/lib/channels/attachment-view';
import type { CardView } from '@/lib/channels/card-text';

import { useHelpful } from '../../../channel-helpful';
import { useMentions } from '../../../channel-mentions';
import { useChannelPostSafety } from '../../../channel-post-safety';
import { useChannelPostText } from '../../../channel-post-text';
import {
    ComposerOption,
    PostingNotice,
    postingState,
    questionBadge,
    type ChannelDirectoryPage,
    useChannelRefusal,
    useChannelSend,
} from '../../../channel-posting';
import { DisplayNamePrompt } from '../../DisplayNamePrompt';
import { channelDirectoryPath } from '../../../directory-path';

interface PostWire {
    id: string;
    authorUserId: string;
    author: ChannelAuthor | null;
    body: string;
    kind: string;
    createdAt: string;
    deleted: boolean;
    resolvedAt: string | null;
    replyCount: number;
    helpful?: { count: number; mine: boolean };
    /** A machine-written card, or null for a post somebody wrote. */
    card?: CardView | null;
    /** P9.6 — metadata only; the bytes are behind membership. */
    attachment?: ChannelAttachmentWire | null;
}

interface ChannelWire {
    id: string;
    joined: boolean;
    banned: boolean;
}

interface PostResponse {
    post: PostWire;
    channelId: string;
    parentPostId: string | null;
}

interface RepliesResponse {
    replies: PostWire[];
    hasMore: boolean;
    /** The post was removed by a moderator or hidden by reports; its thread is not served. */
    parentHidden?: boolean;
}

/** Pages read in one go, so a runaway thread cannot loop. */
const MAX_PAGES_AT_ONCE = 20;

/** What to call the author in the text: their published name, else their farm. */
function nameOf(p: PostWire): string | null {
    return p.card ? null : p.author?.displayName ?? p.author?.farmName ?? null;
}

export function PostPermalinkClient({
    tenantSlug,
    channelId,
    postId,
    myUserId,
    personBlocksEnabled = false,
    directMessagesEnabled = false,
    myFarmHandles = [],
}: {
    tenantSlug: string;
    channelId: string;
    postId: string;
    myUserId: string;
    /** `social.person-blocks`, resolved on the server page. */
    personBlocksEnabled?: boolean;
    /** `social.direct-messages`, resolved on the server page. */
    directMessagesEnabled?: boolean;
    /** The reader's own farms, which get no «Пиши». */
    myFarmHandles?: readonly string[];
}) {
    const t = useTranslations('channels');
    const tMessage = useTranslations('messageFarm');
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

    // LITERAL person-scoped paths — channel policies key on `app.user_id`, so
    // `useTenantApiUrl()` would build a tenant route that reads zero rows with
    // no error (#1664).
    const postPath = `/api/social/channel-posts/${encodeURIComponent(postId)}`;
    const { data, error, isLoading, mutate } = useSWR<PostResponse>(
        postPath,
        (url: string) => apiGet<PostResponse>(url),
    );

    // The answers past the first page, read with «Още отговори».
    const [later, setLater] = React.useState<{ rows: PostWire[]; hasMore: boolean } | null>(null);
    /** The answer just sent, until it is on the screen. */
    const ownAnswer = React.useRef<string | null>(null);

    // Conditional on the post having any, so a reply's permalink issues no
    // second request: `null` as the SWR key is how a fetch is skipped.
    const wantsReplies = Boolean(data && !data.parentPostId && data.post.replyCount > 0);
    const { data: thread, error: threadError, mutate: mutateThread } = useSWR<RepliesResponse>(
        wantsReplies ? `${postPath}/replies` : null,
        (url: string) => apiGet<RepliesResponse>(url),
        {
            // This read is the first page only. Read on by itself for an answer
            // of one's own, and for a reader who had already reached the end:
            // nothing else would show them what was added since.
            onSuccess: (page) => {
                const from = [...page.replies, ...(later?.rows ?? [])].pop();
                const wanted = ownAnswer.current !== null || later?.hasMore === false;
                if (page.hasMore && from && wanted) void loadLater(from, MAX_PAGES_AT_ONCE);
            },
        },
    );

    // Membership decides whether attachment BYTES are requested at all — the
    // same directory read the feed makes, so SWR serves it from one cache.
    const directory = useSWR<ChannelDirectoryPage<ChannelWire>>(
        channelDirectoryPath(tenantSlug),
        (url: string) => apiGet<ChannelDirectoryPage<ChannelWire>>(url),
    );
    const channel = directory.data?.channels.find((c) => c.id === channelId);
    const closed = directory.data?.closed?.find((c) => c.id === channelId);
    const channelKnown = directory.data !== undefined;
    const joined = channel?.joined === true || closed !== undefined;
    const banned = (channel ?? closed)?.banned === true;
    const membership = React.useMemo(
        () => (channelKnown ? { joined, banned } : undefined),
        [channelKnown, joined, banned],
    );

    const [laterFailed, setLaterFailed] = React.useState(false);
    const [loadingLater, setLoadingLater] = React.useState(false);

    const parentHidden = thread?.parentHidden === true;
    const posts = React.useMemo(() => {
        if (!data) return [];
        // The server withholds the WHOLE thread of a hidden post, so the pages
        // read before it was hidden go too.
        if (parentHidden) return [data.post];
        const first = thread?.replies ?? [];
        const seen = new Set(first.map((p) => p.id));
        return [data.post, ...first, ...(later?.rows ?? []).filter((p) => !seen.has(p.id))];
    }, [data, thread, parentHidden, later]);
    const hasMore = !parentHidden && (later ? later.hasMore : thread?.hasMore === true);

    /** Read on from `from`: one page, or up to the end of the thread. */
    const loadLater = async (from: PostWire, pages = 1) => {
        setLoadingLater(true);
        setLaterFailed(false);
        try {
            let last = from;
            for (let i = 0; i < pages; i += 1) {
                const page = await apiGet<RepliesResponse>(
                    `${postPath}/replies?after=${encodeURIComponent(last.createdAt)}`
                    + `&afterId=${encodeURIComponent(last.id)}`,
                );
                if (page.parentHidden) {
                    await mutateThread();
                    break;
                }
                setLater((prev) => {
                    const kept = prev?.rows ?? [];
                    const seen = new Set(kept.map((p) => p.id));
                    return {
                        rows: [...kept, ...page.replies.filter((p) => !seen.has(p.id))],
                        hasMore: page.hasMore,
                    };
                });
                if (!page.hasMore || page.replies.length === 0) break;
                last = page.replies[page.replies.length - 1]!;
            }
        } catch {
            setLaterFailed(true);
        } finally {
            setLoadingLater(false);
        }
    };

    const safety = useChannelPostSafety({
        posts,
        myUserId,
        personBlocksEnabled,
        // A blocked person's replies leave the thread in the QUERY; refetch.
        // The post itself stays (`readPost` is addressed by id), which is why
        // the bubble's controls are the thing that changes, not the page.
        onBlocked: () => {
            setLater(null);
            void mutate();
            void mutateThread();
        },
        onDeleted: () => {
            void mutate();
            void mutateThread();
        },
    });
    const { isBlockable, isDeletedHere } = safety;

    const isReply = Boolean(data?.parentPostId);
    const gone = !data || data.post.deleted || isDeletedHere(data.post.id) || parentHidden;
    const posting = postingState(directory, channelId);
    const canAnswer = !isReply && !gone && posting === 'open';
    const { helpfulFor, ...helpful } = useHelpful({ posts, myUserId, canPress: posting === 'open' });

    const messages: TimelineMessage[] = React.useMemo(() => {
        // NO reversal — see the header. The post, then its answers in the
        // order they were given.
        return posts.map((p) => ({
            id: p.id,
            senderUserId: p.authorUserId,
            createdAt: p.createdAt,
            // The BOOLEAN, not a fabricated date: a channel post has no
            // deletion timestamp, because the three removal columns are
            // collapsed so a reader cannot tell a moderator's act from the
            // author's.
            deleted: p.deleted || isDeletedHere(p.id),
            ...postText(p),
            attachment: channelAttachmentView(p, membership, attachmentLabels),
            blockable: isBlockable(p),
            badge: questionBadge(p, t),
            helpful: helpfulFor(p),
            // Answering a person by name needs a name, and somewhere to write.
            replyable: canAnswer && p.authorUserId !== myUserId && nameOf(p) !== null,
        }));
    }, [
        posts, postText, membership, attachmentLabels, isBlockable, isDeletedHere, t,
        canAnswer, myUserId, helpfulFor,
    ]);

    // The LIST, not `replyCount`: that counts answers from people the reader
    // has blocked, which the thread read leaves out.
    const noAnswers =
        !isReply && !gone && posts.length === 1 && (data.post.replyCount === 0 || Boolean(thread));
    const isQuestion = data?.post.kind === 'QUESTION';

    // ── Answering ──
    const [alsoToChannel, setAlsoToChannel] = React.useState(false);
    const sending = useChannelSend(`${postPath}/replies`, async (sentId) => {
        // An audience is chosen for one answer, never remembered for the next.
        setAlsoToChannel(false);
        ownAnswer.current = sentId;
        // The post first: its answer count is what turns the thread read on.
        await mutate();
        await mutateThread();
    });
    const { mention, mentionsFor, clearMentions, ...mentions } = useMentions(channelId, sending.pending);
    const send = async (body: string) => {
        const sent = await sending.send({ body, tenantSlug, alsoToChannel, ...mentionsFor(body) });
        if (sent) clearMentions();
        return sent;
    };
    // The answers hang off one post, so answering an ANSWER tells its author
    // only by naming them. A ref: the timeline keeps the first function it got.
    const postsNow = React.useRef(posts);
    React.useEffect(() => {
        postsNow.current = posts;
    }, [posts]);
    const answerPerson = React.useCallback((id: string) => {
        const post = postsNow.current.find((p) => p.id === id);
        const name = post ? nameOf(post) : null;
        if (post && name) mention({ userId: post.authorUserId, name });
    }, [mention]);

    const shownIds = messages.map((m) => m.id).join();
    React.useEffect(() => {
        const id = ownAnswer.current;
        if (!id || !shownIds.split(',').includes(id)) return;
        ownAnswer.current = null;
        document
            .querySelector(`[data-row-key=${JSON.stringify(id)}]`)
            ?.scrollIntoView({ block: 'nearest' });
    }, [shownIds]);

    // ── «Решено», by the person who asked and nobody else ──
    const sentenceFor = useChannelRefusal();
    // A ref as well, for `useChannelSend`'s reason.
    const solvingNow = React.useRef(false);
    const [solving, setSolving] = React.useState(false);
    const [solveError, setSolveError] = React.useState<string | null>(null);
    const maySolve = isQuestion && !isReply && !gone && data?.post.authorUserId === myUserId;
    const toggleSolved = async () => {
        if (!data || solvingNow.current) return;
        solvingNow.current = true;
        setSolving(true);
        setSolveError(null);
        try {
            const { resolvedAt } = await apiPut<{ resolvedAt: string | null }>(
                `${postPath}/resolved`,
                { resolved: !data.post.resolvedAt },
            );
            await mutate({ ...data, post: { ...data.post, resolvedAt } }, { revalidate: false });
        } catch (err) {
            setSolveError(sentenceFor(err));
        } finally {
            solvingNow.current = false;
            setSolving(false);
        }
    };

    // «Пиши» to the farm the post was written as (#3861), on the opened post
    // alone — the iPhone's rule. A hidden post has no author, so no farm either.
    const author = data && !isDeletedHere(data.post.id) ? data.post.author : null;
    const writeToHandle =
        directMessagesEnabled
        && data?.post.authorUserId !== myUserId
        && author?.farmHandle
        && !myFarmHandles.includes(author.farmHandle)
            ? author.farmHandle
            : null;

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="shrink-0 space-y-tight pb-default">
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: `/t/${tenantSlug}/dashboard` },
                        { label: t('breadcrumbCurrent'), href: `/t/${tenantSlug}/channels` },
                        {
                            label: t('breadcrumbChannel'),
                            href: `/t/${tenantSlug}/channels/${channelId}`,
                        },
                        { label: t('permalinkBreadcrumb') },
                    ]}
                />
                <Heading level={1}>{t(isQuestion ? 'question' : 'permalinkBreadcrumb')}</Heading>
            </div>

            {error && !data ? (
                /*
                 * One state for every failure, including the 404. A post that
                 * was hard-deleted and a post id that never existed are the
                 * same observation from here, and the server deliberately
                 * tells them apart no further.
                 */
                <ErrorState
                    description={t('permalinkLoadError')}
                    onRetry={() => void mutate()}
                />
            ) : isLoading || !data ? (
                <div className="space-y-default" aria-busy="true">
                    {[0, 1].map((i) => (
                        <Skeleton key={i} className="h-12 w-full rounded-lg" />
                    ))}
                </div>
            ) : (
                <>
                    {data.parentPostId ? (
                        <div className="shrink-0 pb-default text-xs text-content-muted">
                            <Link
                                href={`/t/${tenantSlug}/channels/${channelId}/posts/${data.parentPostId}`}
                                className="underline"
                            >
                                {t('permalinkParentLink')}
                            </Link>
                        </div>
                    ) : null}

                    {safety.dialogs}
                    <MessageTimeline
                        messages={messages}
                        myUserId={myUserId}
                        className="min-h-0 flex-1"
                        {...safety.timelineProps}
                        onRequestReply={answerPerson}
                        replyLabel={t('mention.reply')}
                        onToggleHelpful={helpful.onToggleHelpful}
                    />
                    {helpful.notice}

                    {parentHidden ? (
                        <p className="shrink-0 pt-default text-sm text-content-muted">{t('parentHidden')}</p>
                    ) : noAnswers ? (
                        <p className="shrink-0 pt-default text-sm text-content-muted">{t('noReplies')}</p>
                    ) : null}
                    {(threadError && !thread) || laterFailed ? (
                        <p role="alert" className="shrink-0 pt-default text-sm text-content-error">
                            {t('repliesLoadError')}
                        </p>
                    ) : null}
                    {threadError && !thread ? (
                        <Button variant="secondary" className="shrink-0 self-start" onClick={() => void mutateThread()}>
                            {t('retry')}
                        </Button>
                    ) : null}
                    {hasMore ? (
                        <Button
                            variant="secondary"
                            className="shrink-0 self-start"
                            loading={loadingLater}
                            onClick={() => void loadLater(posts[posts.length - 1]!)}
                        >
                            {t('moreReplies')}
                        </Button>
                    ) : null}

                    {maySolve ? (
                        <div className="shrink-0 space-y-tight pt-default">
                            <Button variant="secondary" loading={solving} onClick={() => void toggleSolved()}>
                                {t(data.post.resolvedAt ? 'reopen' : 'markSolved')}
                            </Button>
                            {solveError ? (
                                <p role="alert" className="text-sm text-content-error">{solveError}</p>
                            ) : null}
                        </div>
                    ) : null}

                    {writeToHandle ? (
                        <MessageFarmButton
                            handle={writeToHandle}
                            tenantSlug={tenantSlug}
                            variant="secondary"
                            className="shrink-0 pt-default"
                            label={
                                author?.farmName
                                    ? tMessage('writeTo', { farm: author.farmName })
                                    : tMessage('writeToFarm')
                            }
                        />
                    ) : null}

                    {isReply || gone ? null : posting === 'open' ? (
                        <div className="shrink-0 space-y-default pt-default">
                            <DisplayNamePrompt
                                userId={myUserId}
                                onSaved={() => {
                                    void mutate();
                                    void mutateThread();
                                }}
                            />
                            <ComposerOption
                                label={t('alsoToChannel')}
                                hint={t('alsoToChannelHint')}
                                checked={alsoToChannel}
                                onChange={setAlsoToChannel}
                                disabled={sending.pending}
                                error={sending.error}
                            />
                            {mentions.notice}
                            <MessageComposer
                                handle={mentions.composer}
                                leading={mentions.button}
                                onSend={send}
                                pending={sending.pending}
                                placeholder={t('replyPlaceholder')}
                                sendLabel={tChat('send')}
                            />
                        </div>
                    ) : (
                        <PostingNotice state={posting} channelId={channelId} directory={directory} />
                    )}

                    <div className="shrink-0 pt-default text-xs text-content-muted">
                        <Link
                            href={`/t/${tenantSlug}/channels/${channelId}`}
                            className="underline"
                        >
                            {t('permalinkOpenChannel')}
                        </Link>
                    </div>
                </>
            )}
        </div>
    );
}
