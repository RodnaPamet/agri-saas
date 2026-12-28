'use client';

/**
 * One direct conversation, read and written (P8.4, #2798).
 *
 * Composed entirely from P8.3's primitives — `MessageTimeline`,
 * `MessageComposer` — so day grouping, bubble grouping, the «Нови съобщения»
 * divider, the long-press reaction gesture and the keyboard inset all arrive
 * without this file knowing about any of them.
 *
 * ## The read cursor is FROZEN on arrival
 *
 * `firstUnreadId` is computed ONCE, from the `lastReadAt` the first response
 * carried, and then held for the life of the screen. Marking the conversation
 * read is the next thing this component does, so a divider derived from live
 * data would vanish under the reader's eyes a moment after they arrived — the
 * one thing a "new messages" marker must not do. `MessageTimeline` takes it as
 * a prop precisely so the caller owns that decision.
 *
 * ## A REQUEST has three shapes, and only one of them gets a composer
 *
 * `Conversation.state` plus who opened it decides what the bottom of the
 * screen is:
 *
 *   - `ACCEPTED`                     → the composer.
 *   - `REQUEST`, opened by SOMEBODY ELSE → accept / decline. P8.1's rule is
 *     that a stranger gets ONE message until accepted, and that rule lives on
 *     `Conversation.lastMessageAt` being NULL — so the recipient answering is
 *     what opens the conversation, not a second message arriving.
 *   - `REQUEST`, opened by ME        → the composer until my one message is
 *     written («Пиши» opens a conversation with nothing in it), then a stated
 *     wait. The server would refuse a second message, so offering a composer
 *     that fails is worse than not offering one.
 *   - `DECLINED`                     → a stated end, and no composer. Only the
 *     person who declined sees it, by opening the address again: the one who
 *     opened the request gets the not-found a missing conversation gets.
 *
 * ## Paging up, and the anchoring it needs (#2826)
 *
 * `readConversation` pages BACKWARD on a `(createdAt, id)` keyset and returns
 * `olderCursor` + `hasOlder`. The newest page comes from SWR and is polled;
 * older pages accumulate HERE, prepended, because a poll must refresh the
 * newest page without discarding what the reader has already pulled in.
 *
 * A prepend cannot be restored by scroll OFFSET. react-window v2 keys its
 * measurement cache by INDEX and v2 removed `itemKey`, so inserting rows above
 * the viewport re-points every cached height at a different message and the
 * estimated extent above the reader is wrong until it has been scrolled
 * through. So the timeline exposes `anchor()` / `restore()` and this page
 * decides WHEN: capture before the fetch, restore after the commit that adds
 * the rows.
 *
 * The policy stays here rather than in the primitive because only the page
 * knows a prepend is happening — a timeline that anchored on every render
 * would impose one policy on every future consumer, which is the argument
 * `<SwipeRow>` makes for committing nothing.
 *
 * ## «Изтрий» waits, and a poll must not undo it (#3857)
 *
 * The message reads as deleted at once and the server is told five seconds
 * later. The poll keeps bringing the words back meanwhile, so what was deleted
 * here is held apart from the payload (`deletedIds`) and applied over it.
 *
 * ## A message with no signal stays here, marked «Чака сигнал» (#4079)
 *
 * It is kept by `waiting-messages.ts`, in the memory of the page, and shown
 * under the messages the server has. This screen only shows it and offers what
 * the person can do; when it goes and what an answer means is decided there.
 *
 * ## The counterparty is the sender of a message that is not mine
 *
 * The payload names people only on messages, which is the same constraint P5.3
 * worked under for the exchange thread header, and the same consequence: the
 * block control appears only once the other party has written. That matches
 * the standing rule that you can block somebody who has already written to
 * you, rather than being a limitation to work around.
 *
 * «Сигнализирай» IS here now, PER MESSAGE — #2833 closed the gap it was
 * waiting on. `captureSnapshot` has a `DIRECT_MESSAGE` arm that reads through
 * the Prisma client (so the body decrypts rather than snapshotting `v2:…`) and
 * asserts the reporter is a PARTICIPANT, which no other subject kind has had
 * to do: that capture runs privileged, so without it a crafted id would pull
 * two strangers' private conversation into the moderation queue.
 *
 * It is per-message rather than a header control because a notice names ONE
 * message. The bubble decides whether to offer it — never on your own, never on
 * a deleted one (P5.3) — so this passes the callback unconditionally and does
 * not re-implement that rule.
 *
 * **A moderator cannot REMOVE a direct message** (owner ruling 2026-11-08):
 * suspension is the remedy. So nothing here may promise a takedown; the
 * dialog's existing copy says the notice will be reviewed, which stays true.
 */
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import useSWR from 'swr';

import { EditMessageDialog } from '@/components/chat/edit-message-dialog';
import { MessageComposer } from '@/components/chat/message-composer';
import {
    MessageTimeline,
    type MessageTimelineHandle,
    type TimelineAnchor,
    type TimelineMessage,
} from '@/components/chat/message-timeline';
import { ReactionPicker } from '@/components/chat/reaction-picker';
import { useNewestInView } from '@/components/chat/use-newest-in-view';
import { usePhotoAttach } from '@/components/chat/use-photo-attach';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { BlockPersonButton } from '@/components/trust-safety/BlockPersonButton';
import { useOwnBlocks } from '@/components/trust-safety/use-own-blocks';
import { ReportDialog } from '@/components/trust-safety/ReportDialog';
import { Button } from '@/components/ui/button';
import { ErrorState } from '@/components/ui/error-state';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { Skeleton } from '@/components/ui/skeleton';
import { Heading } from '@/components/ui/typography';
import { ApiClientError, apiDelete, apiGet, apiPatch, apiPost, parseApiError } from '@/lib/api-client';
import { useTenantContext, useTenantHref } from '@/lib/tenant-context-provider';
import { makeAuthorLabel } from '@/lib/channels/author-label';
import { firstHttpsLink } from '@/lib/messaging/first-https-link';
import { sendOrKeep, type SendRefusal } from '@/lib/messaging/waiting-messages';

import { useMarkConversationRead } from './use-mark-conversation-read';
import { useWaitingInConversation } from './use-waiting-in-conversation';

interface MessageWire {
    id: string;
    senderUserId: string;
    body: string | null;
    createdAt: string;
    editedAt: string | null;
    deletedAt: string | null;
    reactions: { userId: string; emoji: string }[];
    /** Optional on the wire, like `counterparty` below. */
    attachment?: { mime: string; bytes: number; sha256: string } | null;
    linkCard?: { url: string; title: string | null; description: string | null } | null;
    replyTo?: {
        id: string;
        senderUserId: string;
        body: string | null;
        deleted: boolean;
    } | null;
}

interface ConversationWire {
    id: string;
    state: 'REQUEST' | 'ACCEPTED' | 'DECLINED';
    initiatedByUserId: string;
    /**
     * The other person (2026-12-22): their PUBLISHED name and the farm they
     * speak as here. Optional on the wire so a payload from before the field
     * renders the neutral label rather than failing.
     */
    counterparty?: { userId: string | null; displayName: string | null; farmName: string | null } | null;
    lastMessageAt: string | null;
    lastReadAt: string | null;
    /** «Видяно»: the newest of my messages they have seen. Optional like the above. */
    readReceipt?: { messageId: string; readAt: string } | null;
    messages: MessageWire[];
    olderCursor: string | null;
    hasOlder: boolean;
}

export interface DmConversationClientProps {
    readonly conversationId: string;
    readonly myUserId: string;
    /** `social.person-blocks`, resolved server-side — there is no client flags hook. */
    readonly personBlocksEnabled: boolean;
}

export function DmConversationClient({
    conversationId,
    myUserId,
    personBlocksEnabled,
}: DmConversationClientProps) {
    const t = useTranslations('chat');
    // The parent destination's name comes from ITS namespace, not a second
    // copy under `chat.`. «Съобщения» belongs to the exchange messaging screen
    // (owner ruling 2026-11-07), and a breadcrumb naming that destination must
    // read the same value the screen's own title does — coining a second one
    // is how a surface ends up with two names, which is the defect
    // `docs/nav-vocabulary.md` exists to prevent.
    const tExchange = useTranslations('exchange.messaging');
    // The report control's accessible name comes from the trust-safety
    // namespace rather than `chat`, so one string serves every surface that
    // offers «Сигнализирай».
    const tReport = useTranslations('trustSafety.report');
    const tenantHref = useTenantHref();
    const { tenantSlug } = useTenantContext();
    const router = useRouter();
    // ONE spelling of «name, farm», the channel author's: same key, same
    // joiner, so a person reads identically in a channel and in a DM.
    const tChannels = useTranslations('channels');
    const personLabel = React.useMemo(
        () => makeAuthorLabel((vars) => tChannels('authorNameAndFarm', vars)),
        [tChannels],
    );

    // A LITERAL person-scoped path. Every other fetch on this screen's
    // neighbours builds `/api/t/{tenantSlug}/…`; these policies key on
    // `app.user_id`, which only `runInUserContext` sets, so a tenant route
    // would read zero rows with no error.
    const path = `/api/social/conversations/${encodeURIComponent(conversationId)}`;
    const { data, error, isLoading, mutate } = useSWR<ConversationWire>(
        path,
        (url: string) => apiGet<ConversationWire>(url),
        { refreshInterval: 30_000 },
    );

    const [sending, setSending] = React.useState(false);
    const [responding, setResponding] = React.useState(false);

    // Frozen per CONVERSATION on the first payload that arrives, then never
    // recomputed — see the header for why.
    //
    // STATE adjusted during render, not a ref. A ref was the first draft and
    // `react-hooks/refs` refuses it: reading or writing `ref.current` during
    // render is unsafe under concurrent rendering, where a render can be
    // discarded and replayed — the write would survive the discard and the
    // "first" payload would be whichever render happened to run. The lint gate
    // is a CEILING, so four new warnings also cost something real.
    //
    // Keyed by `data.id` so navigating to a DIFFERENT conversation recomputes,
    // while a poll of the SAME one does not. Calling a setter during render is
    // React's documented way to adjust state when inputs change, and it does
    // not schedule an extra commit the way an effect would — an effect here
    // would paint one frame with no divider and then add it.
    const [frozenUnread, setFrozenUnread] = React.useState<{
        for: string;
        id: string | null;
    } | null>(null);
    if (data && frozenUnread?.for !== data.id) {
        const readAt = data.lastReadAt ? Date.parse(data.lastReadAt) : null;
        const firstUnseen = data.messages.find(
            (m) =>
                m.senderUserId !== myUserId &&
                (readAt === null || Date.parse(m.createdAt) > readAt),
        );
        setFrozenUnread({ for: data.id, id: firstUnseen?.id ?? null });
    }

    /**
     * Older pages, oldest-first, ahead of SWR's newest page.
     *
     * Page state rather than SWR cache mutation: the 30-second poll replaces
     * the newest page wholesale, and folding older pages into that cache would
     * make every poll either discard them or merge them, which is a
     * reconciliation this screen does not need. Keyed by conversation so
     * navigating away and back does not resurrect somebody else's history.
     */
    const [older, setOlder] = React.useState<{
        for: string;
        rows: ConversationWire['messages'];
        cursor: string | null;
        hasOlder: boolean;
    } | null>(null);
    const [loadingOlder, setLoadingOlder] = React.useState(false);

    if (data && older && older.for !== data.id) setOlder(null);

    const sameConversation = Boolean(data && older && older.for === data.id);
    const cursor = sameConversation ? older!.cursor : (data?.olderCursor ?? null);
    const hasOlder = sameConversation ? older!.hasOlder : (data?.hasOlder ?? false);

    const timeline = React.useRef<MessageTimelineHandle | null>(null);

    // Which message «Сигнализирай» was pressed on, or null. One piece of state
    // rather than a dialog per bubble: the dialog is a modal, so only one can
    // be open, and mounting 200 of them is the windowing problem again.
    const [reportingMessageId, setReportingMessageId] = React.useState<string | null>(null);
    /** Set by the loader, consumed by the layout effect after the commit. */
    const pendingAnchor = React.useRef<TimelineAnchor | null>(null);

    const loadOlder = React.useCallback(async () => {
        if (!data || !cursor || loadingOlder) return;
        // CAPTURED BEFORE THE FETCH, not after: between the two the reader may
        // scroll, and an anchor read after the await would record where they
        // ended up rather than where the prepend has to put them back.
        pendingAnchor.current = timeline.current?.anchor() ?? null;
        setLoadingOlder(true);
        try {
            const page = await apiGet<ConversationWire>(
                `${path}?before=${encodeURIComponent(cursor)}`,
            );
            setOlder((prev) => {
                const kept = prev && prev.for === data.id ? prev.rows : [];
                // DEDUPED BY ID. The newest page is a moving window — new
                // messages shift it — so a page boundary can overlap, and a
                // duplicate row would get a duplicate React key and an anchor
                // that matches two elements.
                const seen = new Set(kept.map((m) => m.id));
                const fresh = page.messages.filter((m) => !seen.has(m.id));
                return {
                    for: data.id,
                    rows: [...fresh, ...kept],
                    cursor: page.olderCursor,
                    hasOlder: page.hasOlder,
                };
            });
        } catch {
            // A failed page must not clear the anchor on the floor: leaving it
            // set would restore on some LATER commit, moving the reader for no
            // reason they can see.
            pendingAnchor.current = null;
        } finally {
            setLoadingOlder(false);
        }
    }, [data, cursor, loadingOlder, path]);

    /**
     * Restore AFTER the commit that added the rows, before the browser paints.
     *
     * `useLayoutEffect`, not `useEffect`: an effect runs after paint, so the
     * reader would see one frame at the wrong position — which is the jump
     * this whole phase is about.
     */
    React.useLayoutEffect(() => {
        if (!pendingAnchor.current) return;
        timeline.current?.restore(pendingAnchor.current);
        pendingAnchor.current = null;
    }, [older]);

    // Messages deleted here. An id STAYS after the commit: an older page is not
    // fetched again and would otherwise bring the words back on this screen.
    const [deletedIds, setDeletedIds] = React.useState<ReadonlySet<string>>(() => new Set());
    const toast = useToast();
    const triggerUndoToast = useToastWithUndo();
    const removeMessage = React.useCallback(
        (id: string) => {
            const restore = () => setDeletedIds((prev) => {
                const next = new Set(prev);
                next.delete(id);
                return next;
            });
            setDeletedIds((prev) => new Set(prev).add(id));
            triggerUndoToast({
                message: tExchange('messageRemoved'),
                undoMessage: tExchange('undo'),
                action: () => apiDelete(`/api/social/messages/${encodeURIComponent(id)}`),
                undoAction: restore,
                onCommit: () => void mutate(),
                onError: (err) => {
                    // Already gone, from another device: what was asked for.
                    if (!(err instanceof ApiClientError && err.status === 404)) {
                        restore();
                        toast.error(t('messageDeleteFailed'));
                    }
                    void mutate();
                },
            });
        },
        [mutate, t, tExchange, toast, triggerUndoToast],
    );

    /**
     * Change messages this screen already holds. Both halves: an older page is
     * never fetched again, so without the second an edit there would show the
     * old words until the person left and came back.
     */
    const patchMessages = React.useCallback(
        (change: (m: MessageWire) => MessageWire) => {
            void mutate(
                (now) => (now ? { ...now, messages: now.messages.map(change) } : now),
                { revalidate: false },
            );
            setOlder((prev) => (prev ? { ...prev, rows: prev.rows.map(change) } : prev));
        },
        [mutate],
    );

    const [reactingToId, setReactingToId] = React.useState<string | null>(null);
    const [editingId, setEditingId] = React.useState<string | null>(null);

    /** Shown at once, put back when the server refuses. */
    const setReaction = async (id: string, emoji: string, on: boolean) => {
        const show = (given: boolean) => patchMessages((m) => {
            if (m.id !== id) return m;
            const others = m.reactions.filter((r) => r.userId !== myUserId || r.emoji !== emoji);
            return { ...m, reactions: given ? [...others, { userId: myUserId, emoji }] : others };
        });
        show(on);
        const url = `/api/social/messages/${encodeURIComponent(id)}/reactions`;
        try {
            if (on) await apiPost(url, { emoji });
            else {
                await apiDelete(url, {
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ emoji }),
                });
            }
        } catch (err) {
            // Already taken back, from another device: what was asked for.
            if (!(!on && err instanceof ApiClientError && err.status === 404)) {
                show(!on);
                toast.error(t('reactionFailed'));
            }
        }
        void mutate();
    };

    const saveEdit = async (id: string, body: string) => {
        await apiPatch(`/api/social/messages/${encodeURIComponent(id)}`, { body });
        const editedAt = new Date().toISOString();
        patchMessages((m) => {
            if (m.id === id) return { ...m, body, editedAt };
            return m.replyTo?.id === id ? { ...m, replyTo: { ...m.replyTo, body } } : m;
        });
        void mutate();
    };

    // Who a quote is from. The person's name is already the heading, so the
    // messages themselves carry none (`senderLabel: ''` below).
    const theirName = personLabel(data?.counterparty ?? null) ?? t('personUnknown');
    // Without the farm, which on a phone would leave no room for the quote.
    const theirShortName = data?.counterparty?.displayName?.trim() || theirName;
    const quoteAuthor = React.useCallback(
        (userId: string) => (userId === myUserId ? tExchange('you') : theirShortName),
        [myUserId, theirShortName, tExchange],
    );

    const receipt = data?.readReceipt;
    const messages: TimelineMessage[] = React.useMemo(
        () =>
            [
                // Older pages first — the timeline takes oldest-first.
                ...(sameConversation ? older!.rows : []),
                ...(data?.messages ?? []),
            ].map((m) => ({
                id: m.id,
                senderUserId: m.senderUserId,
                body: m.body ?? '',
                createdAt: m.createdAt,
                editedAt: m.editedAt,
                deletedAt: m.deletedAt,
                deleted: deletedIds.has(m.id),
                senderLabel: '',
                reactions: m.reactions,
                seenAt: receipt?.messageId === m.id ? receipt.readAt : null,
                // The route that asks whether the reader is in the
                // conversation, never the stored file.
                attachment: m.attachment
                    ? {
                        kind: 'image' as const,
                        src: `/api/social/messages/${encodeURIComponent(m.id)}/photo`,
                        label: t('photoAttachment'),
                    }
                    : null,
                linkCard: m.linkCard,
                replyTo: m.replyTo
                    ? { ...m.replyTo, deleted: m.replyTo.deleted || deletedIds.has(m.replyTo.id) }
                    : null,
            })),
        [data?.messages, data?.id, receipt, older, deletedIds, t],
    );

    // The newest message from the other party names them. Searched from the
    // END so a long history does not make this depend on who spoke first.
    const counterpartyUserId = React.useMemo(() => {
        const fromThem = [...(data?.messages ?? [])]
            .reverse()
            .find((m) => m.senderUserId !== myUserId);
        return fromThem?.senderUserId ?? null;
    }, [data?.messages, myUserId]);

    const ownBlocks = useOwnBlocks(personBlocksEnabled);

    const gone = error instanceof ApiClientError && [401, 403, 404].includes(error.status);

    // Opens at the newest message and says when it is on the screen, which is
    // the only time this conversation counts as read.
    const [newestEnd, setNewestEnd] = React.useState<HTMLElement | null>(null);
    const newestInView = useNewestInView(newestEnd);
    useMarkConversationRead({
        path: data && !gone ? path : null,
        newestAt: data?.messages.at(-1)?.createdAt ?? null,
        theirNewestAt: data?.messages.findLast((m) => m.senderUserId !== myUserId)?.createdAt ?? null,
        inView: newestInView,
    });

    // Written here and not on the server yet. The one being sent right now is
    // still in the composer, so it is not shown a second time.
    const [sendingKey, setSendingKey] = React.useState<string | null>(null);
    const waiting = useWaitingInConversation({
        userId: myUserId,
        conversationId,
        shown: data?.messages,
        exceptKey: sendingKey,
        onSent: () => void mutate(),
    });
    const waitingRows: TimelineMessage[] = waiting.map(({ message, delivery }) => {
        const quoted = messages.find((m) => m.id === message.replyToMessageId);
        return {
            id: `waiting:${message.key}`,
            senderUserId: myUserId,
            body: message.body,
            createdAt: message.writtenAt,
            delivery,
            replyTo: quoted
                ? {
                    senderUserId: quoted.senderUserId,
                    body: quoted.body,
                    deleted: Boolean(quoted.deletedAt) || quoted.deleted === true,
                }
                : null,
        };
    });

    // Leaving while a message is on its way: the answer comes to nobody, so
    // the words must not be only here.
    const onScreen = React.useRef(false);
    React.useEffect(() => {
        onScreen.current = true;
        return () => {
            onScreen.current = false;
        };
    }, []);

    /**
     * The message being answered (#2829), held HERE rather than in the
     * composer: the quote has to survive a timeline re-render and a poll, and
     * `MessageComposer` does the clearing and this screen decides WHETHER:
     * `send` returns `false` on failure, which keeps both the text and the
     * quote. That contract exists because the composer used to clear
     * unconditionally and synchronously, so a failed send lost the operator's
     * words — see `message-composer.tsx`'s `onSend`.
     *
     * The ID is the state and the quoted TEXT is derived from `messages` on
     * every render. Storing a snapshot of the body instead would show the
     * operator a quote of something the other party has since retracted, and
     * the payload already re-reads `replyTo` for exactly that reason.
     */
    /**
     * A failed send, surfaced the way the sibling exchange screen surfaces
     * one. Reset on the next ATTEMPT rather than on a timer, so the message
     * stays until the operator does something about it.
     */
    const [sendError, setSendError] = React.useState<string | null>(null);
    const [replyToId, setReplyToId] = React.useState<string | null>(null);

    /**
     * The quoted message, DERIVED — no effect, and that is the second draft.
     *
     * A quoted message that has since been DELETED, or that has left the page,
     * must stop being quoted: the operator chose to answer something that is
     * no longer there, and quoting it as «изтрито» shows them a quote they did
     * not pick. The first draft cleared `replyToId` from a `useEffect`, which
     * `react-hooks/set-state-in-effect` flagged — correctly. Deriving it means
     * one source of truth, no cascading render and no warning to suppress.
     *
     * The consequence is that `replyToId` may name a message this returns null
     * for, so **every consumer reads `replyingTo`, never `replyToId`** — the
     * send below included, or a vanished target would still be sent.
     */
    const replyingTo = React.useMemo(() => {
        if (!replyToId) return null;
        const found = messages.find((m) => m.id === replyToId) ?? null;
        return found && !found.deletedAt && !found.deleted ? found : null;
    }, [replyToId, messages]);

    // The photo route takes no quoted message, so a photo and an answer replace
    // each other rather than the quote being dropped without a word.
    const photo = usePhotoAttach({ sending, onChosen: () => setReplyToId(null) });
    const clearPhoto = photo.clear;

    /** Send the photograph, with the words as its caption. */
    const sendPhoto = async (file: File, caption: string) => {
        setSending(true);
        setSendError(null);
        photo.fail(null);
        try {
            const form = new FormData();
            form.set('photo', file);
            if (caption) form.set('body', caption);
            form.set('tenantSlug', tenantSlug);
            const res = await fetch(`${path}/photos`, { method: 'POST', body: form });
            if (!res.ok) {
                // A coded refusal arrives in the reader's language. The rate
                // limit and a server fault do not, so those are worded here.
                const { message } = await parseApiError(res);
                photo.fail(
                    res.status === 429
                        ? t('photoTooMany')
                        : (res.status < 500 && message) || t('sendFailed'),
                );
                return false;
            }
            clearPhoto();
            await mutate();
            return true;
        } catch {
            photo.fail(t('sendFailed'));
            return false;
        } finally {
            setSending(false);
        }
    };

    /** Why the server said no, in its own words where it has any for the reader. */
    const refusedText = React.useCallback(
        (refusal: SendRefusal) => {
            if (refusal.kind === 'tooMany') return t('waitingTooMany');
            return (refusal.kind === 'refused' && refusal.message) || t('sendFailed');
        },
        [t],
    );

    const send = React.useCallback(
        async (body: string) => {
            setSending(true);
            setSendError(null);
            const key = crypto.randomUUID();
            setSendingKey(key);
            try {
                const outcome = await sendOrKeep({
                    key,
                    userId: myUserId,
                    conversationId,
                    url: `${path}/messages`,
                    to: theirName,
                    body,
                    // The server makes the card, and one it cannot make does
                    // not stop the message.
                    linkUrl: firstHttpsLink(body) ?? undefined,
                    // `replyingTo`, NOT `replyToId` — see that memo. The id
                    // can name a message that has since been deleted or paged
                    // out, and the derived value is the only one that has
                    // applied those rules.
                    replyToMessageId: replyingTo?.id,
                    // The farm this person speaks as — recorded ONCE per
                    // conversation, server-side, and only when none is yet.
                    tenantSlug,
                }, () => onScreen.current);
                if (outcome.kind === 'refused') {
                    setSendError(refusedText(outcome.refusal));
                    // `false`, so the composer KEEPS the words, and the quote
                    // stays with them: a retry must not drop their context.
                    return false;
                }
                // Sent, or kept with its quote in the list above the box.
                setReplyToId(null);
                // A file refused earlier is settled: the person wrote instead.
                clearPhoto();
                if (outcome.kind === 'sent') await mutate();
                return true;
            } finally {
                setSendingKey(null);
                setSending(false);
            }
        },
        [conversationId, path, myUserId, theirName, mutate, replyingTo, tenantSlug, refusedText, clearPhoto],
    );

    const respond = React.useCallback(
        async (decision: 'ACCEPT' | 'DECLINE') => {
            setResponding(true);
            try {
                await apiPost(`${path}/respond`, { decision });
                if (decision === 'DECLINE') {
                    // Nothing more can be written here, so back to the list.
                    // The person who declined can still open the address and
                    // read it; see `DECLINED` in the header.
                    router.push(tenantHref('/exchange/threads'));
                    return;
                }
                await mutate();
            } catch {
                toast.error(t('respondFailed'));
                void mutate();
            } finally {
                setResponding(false);
            }
        },
        [path, mutate, router, tenantHref, t, toast],
    );

    // Only with nothing to show: a poll that fails on a weak signal must not
    // take the conversation, and the words being typed, off the screen.
    // One that says it is no longer theirs to read does.
    if (error && (!data || gone)) {
        return (
            <div className="space-y-section p-default">
                <ErrorState description={t('loadError')} onRetry={() => void mutate()} />
                {/* Not lost with the conversation: they are nowhere else. */}
                {waitingRows.length > 0 ? (
                    <MessageTimeline messages={waitingRows} myUserId={myUserId} />
                ) : null}
            </div>
        );
    }

    if (isLoading || !data) {
        return (
            <div className="space-y-default p-default" aria-busy="true">
                <Skeleton className="h-8 w-full sm:w-48" />
                <Skeleton className="h-16 w-full rounded-lg" />
                <Skeleton className="h-16 w-full rounded-lg" />
            </div>
        );
    }

    const theirRequest = data.state === 'REQUEST' && data.initiatedByUserId !== myUserId;
    const myRequest = data.state === 'REQUEST' && data.initiatedByUserId === myUserId;
    // One message until it is accepted, and one that waits for a signal is it.
    const firstMessageWritten = data.lastMessageAt !== null
        || data.messages.some((m) => m.senderUserId === myUserId)
        || waiting.some(({ message }) => message.state !== 'failed');
    const declined = data.state === 'DECLINED';
    // The server refuses both in a request and across a block.
    const mayAmend = data.state === 'ACCEPTED' && !(counterpartyUserId && ownBlocks.isBlocked(counterpartyUserId));
    const reactingTo = messages.find((m) => m.id === reactingToId);
    const editing = messages.find((m) => m.id === editingId);
    const closedReason = declined
        ? t('conversationDeclined')
        : myRequest && firstMessageWritten
            ? t('awaitingAcceptance')
            : null;

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="space-y-default px-default pt-default">
                <PageBreadcrumbs
                    items={[
                        { label: tExchange('inboxTitle'), href: tenantHref('/exchange/threads') },
                        { label: t('directConversation') },
                    ]}
                />
                <div className="flex items-center gap-default">
                    {/*
                      * WHO this is with (2026-12-22) — on a request as well,
                      * which is when it matters most. The neutral label, never
                      * an id and never an empty heading, when the person has
                      * published no name and no farm is recorded.
                      */}
                    <Heading level={1}>
                        {theirName}
                    </Heading>
                    {counterpartyUserId ? (
                        <div className="ml-auto">
                            <BlockPersonButton
                                blockedUserId={counterpartyUserId}
                                enabled={personBlocksEnabled}
                                blocked={ownBlocks.isBlocked(counterpartyUserId)}
                                onChanged={() => {
                                    ownBlocks.refresh();
                                    void mutate();
                                }}
                            />
                        </div>
                    ) : null}
                </div>
            </div>

            {/*
              * THE TIMELINE OWNS ITS SCROLLER, in both branches — #2826. This
              * used to be a `div.overflow-y-auto` here, which worked only
              * because nothing paged up: the windowed branch scrolls itself,
              * so with both live there were two scrollers and a prepend had to
              * be anchored in whichever one happened to be real.
              */}
            {hasOlder ? (
                <div className="flex justify-center border-b border-border-subtle p-tight">
                    <Button
                        size="sm"
                        disabled={loadingOlder}
                        onClick={() => void loadOlder()}
                    >
                        {loadingOlder ? t('loadingOlder') : t('loadOlder')}
                    </Button>
                </div>
            ) : null}
            {reportingMessageId ? (
                <ReportDialog
                    open
                    setOpen={(next) => {
                        // `Dispatch<SetStateAction<boolean>>` — the Modal
                        // primitive passes an updater through, so resolve it
                        // before deciding, rather than assuming a boolean.
                        const open = typeof next === 'function' ? next(true) : next;
                        if (!open) setReportingMessageId(null);
                    }}
                    subjectKind="DIRECT_MESSAGE"
                    subjectId={reportingMessageId}
                />
            ) : null}

            {mayAmend && reactingTo ? (
                <ReactionPicker
                    mine={(reactingTo.reactions ?? []).filter((r) => r.userId === myUserId).map((r) => r.emoji)}
                    onChoose={(emoji) => void setReaction(
                        reactingTo.id,
                        emoji,
                        !reactingTo.reactions?.some((r) => r.userId === myUserId && r.emoji === emoji),
                    )}
                    onClose={() => setReactingToId(null)}
                />
            ) : null}
            {editing ? (
                <EditMessageDialog
                    key={editing.id}
                    initialBody={editing.body}
                    onSave={(body) => saveEdit(editing.id, body)}
                    onClose={() => setEditingId(null)}
                />
            ) : null}

            <MessageTimeline
                ref={timeline}
                messages={waitingRows.length > 0 ? [...messages, ...waitingRows] : messages}
                myUserId={myUserId}
                firstUnreadId={frozenUnread?.id ?? null}
                newestEndRef={setNewestEnd}
                onRequestReport={setReportingMessageId}
                reportLabel={tReport('triggerAria')}
                onRequestReply={
                    declined
                        ? undefined
                        : (id) => {
                            clearPhoto();
                            setReplyToId(id);
                        }
                }
                replyLabel={t('replyToMessage')}
                onRequestReactions={mayAmend ? setReactingToId : undefined}
                onRequestEdit={mayAmend ? setEditingId : undefined}
                editLabel={t('editMessage')}
                onRequestDelete={removeMessage}
                deleteLabel={t('deleteMessage')}
                senderLabel={quoteAuthor}
            />

            {theirRequest ? (
                <div className="space-y-default border-t border-border-subtle p-default">
                    <p className="text-sm text-content-muted">{t('requestExplainer')}</p>
                    <div className="flex gap-tight">
                        <Button
                            variant="primary"
                            disabled={responding}
                            onClick={() => void respond('ACCEPT')}
                        >
                            {t('requestAccept')}
                        </Button>
                        <Button
                            variant="secondary"
                            disabled={responding}
                            onClick={() => void respond('DECLINE')}
                        >
                            {t('requestDecline')}
                        </Button>
                    </div>
                </div>
            ) : (
                <>
                    {/*
                      * Above the composer and OUTSIDE it, matching the sibling
                      * exchange screen: the composer is a primitive shared
                      * with any future chat surface, and a per-screen failure
                      * message is the screen's to render.
                      */}
                    {sendError ? (
                        <p className="px-default pt-default text-sm text-content-error">
                            {sendError}
                        </p>
                    ) : null}
                <MessageComposer
                    // NOT `void send(body)`. The composer reads the result to
                    // decide whether to clear the text, and `void` discards it.
                    onSend={(body) => (photo.file ? sendPhoto(photo.file, body) : send(body))}
                    pending={sending || photo.preparing}
                    photo={{ ...photo, ready: photo.file !== null }}
                    placeholder={t('composerPlaceholder')}
                    sendLabel={t('send')}
                    quoted={
                        replyingTo
                            ? {
                                // A photograph with no words is still answered.
                                body: replyingTo.body || t('photoAttachment'),
                                deleted: Boolean(replyingTo.deletedAt),
                            }
                            : null
                    }
                    onClearQuote={() => setReplyToId(null)}
                    clearQuoteLabel={t('clearQuote')}
                    replyingToLabel={t('replyingTo')}
                    {...(closedReason ? { disabledReason: closedReason } : {})}
                />
                </>
            )}
        </div>
    );
}
