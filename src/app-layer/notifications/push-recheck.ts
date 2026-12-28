/**
 * May this person STILL be told about these things? — #3793.
 *
 * A social push is decided when it is queued and sent later: seconds later on
 * a quiet queue, eight hours later when quiet hours held it. In between the
 * person may have muted the channel or blocked the author, the post may have
 * been removed, the account may have been suspended. So every job that sends
 * one asks again here, at SEND time: `person-push-send`, the 06:00
 * `person-push-summary` and `channel-push-trailing`. One function, so the
 * three cannot come to disagree.
 *
 * ## What is asked
 *
 *   - the ACCOUNT: not suspended, terminated, erased or awaiting deletion;
 *   - the FLAG of the surface, for this person: `social.channels` or
 *     `social.direct-messages`;
 *   - a channel post: the person is a member, not muted or banned; the post is
 *     visible and not their own;
 *   - a direct message: the conversation is still theirs to open (not left,
 *     not declined) and the message has not been retracted;
 *   - a BLOCK between the two people, in either direction — a push is contact
 *     (#3065), so `blockedAmong` rather than the one-way visibility check.
 *
 * ## An account awaiting deletion is refused, and loses no notice it is owed
 *
 * Only social activity enters these jobs. A notice about the account itself
 * goes another way: a statement of reasons is an EMAIL
 * (`statement-dispatch`), and a farm's own alerts are `push-send`'s.
 *
 * ## What cannot be checked is KEPT
 *
 * A push with no subject (the morning digest, the summary itself, a payload or
 * row from an older image) names nothing to look up. It passes on the account,
 * and on the channels flag when it opens a channel page: dropping it would lose
 * a notification on a guess.
 *
 * ## A fixed number of reads
 *
 * One query per question however many items, because a summary may cover a
 * whole night. Privileged, on the global client: `ChannelMembership` and
 * `ConversationParticipant` admit a caller's own row only, and a job has no
 * caller. Ids only; no body is ever read. A read that fails THROWS, so the job
 * is retried or its rows wait — never sent unchecked.
 *
 * That is why the account is read here and not through `isAccountSuspended` and
 * `isDeletionPending`. Those answer a web request and never throw: on a failed
 * read the first says "suspended", which would settle a whole held night
 * unsent, and the second says "not leaving", which would send anyway.
 */
import type { PersonPushDeferralKind } from '@prisma/client';

import { blockedAmong } from '@/app-layer/usecases/person-blocks';
import { resolveFlags } from '@/lib/feature-flags';
import { prisma } from '@/lib/prisma';

/** What a push is about, as a payload's `subject` or a deferral row holds it. */
export interface PushItem {
    kind: PersonPushDeferralKind | null;
    channelId?: string | null;
    postId?: string | null;
    conversationId?: string | null;
    /**
     * A direct message's own `createdAt`, which is how it is identified: the
     * payload carries `occurredAt` and no message id. Absent on an older
     * payload, and then only the conversation can be checked.
     */
    occurredAt?: Date | null;
    /**
     * The farm-relative page the push opens. Read only when there is no
     * subject (the digest, a summary, a trailing push): it is then the one
     * sign of the surface the push belongs to, on an older payload too.
     */
    path?: string | null;
}

export type PushDropReason = 'account' | 'flag' | 'not_reachable' | 'gone' | 'blocked';

export interface PushRecheck<T extends PushItem> {
    kept: T[];
    /** How many items each reason dropped, for the caller's log line. */
    dropped: Partial<Record<PushDropReason, number>>;
    /**
     * The direct conversations among them that are ACCEPTED, which is the one
     * state `sendDirectMessage` takes an answer in. A request is accepted
     * first, on its own screen; writing back into one is refused.
     */
    acceptedConversationIds: ReadonlySet<string>;
}

/** Bounds the reads. A night holds a few dozen items; see the callers. */
export const MAX_RECHECK_ITEMS = 1_000;

const at = (id: string, when: Date) => `${id}@${when.getTime()}`;

export async function recheckPushItems<T extends PushItem>(
    recipientUserId: string,
    items: readonly T[],
): Promise<PushRecheck<T>> {
    if (items.length === 0) return { kept: [], dropped: {}, acceptedConversationIds: new Set() };

    // Terminating an account also sets `suspendedAt`. No row is not a refusal,
    // the reading both helpers give a missing user.
    const account = await prisma.user.findUnique({
        where: { id: recipientUserId },
        select: { suspendedAt: true, deletionRequestedAt: true, pseudonymisedAt: true },
    });
    if (account?.suspendedAt || account?.deletionRequestedAt || account?.pseudonymisedAt) {
        return { kept: [], dropped: { account: items.length }, acceptedConversationIds: new Set() };
    }

    const isPost = (i: PushItem) => i.kind !== 'DIRECT_MESSAGE' && !!i.channelId && !!i.postId;
    const isMessage = (i: PushItem) => i.kind === 'DIRECT_MESSAGE' && !!i.conversationId;
    const postIds = [...new Set(items.filter(isPost).map((i) => i.postId!))];
    const channelIds = [...new Set(items.filter(isPost).map((i) => i.channelId!))];
    const conversationIds = [...new Set(items.filter(isMessage).map((i) => i.conversationId!))];
    const instants = items.filter(isMessage).flatMap((i) => (i.occurredAt ? [i.occurredAt] : []));

    const [flags, memberships, posts, conversations, retracted] = await Promise.all([
        resolveFlags(recipientUserId),
        prisma.channelMembership.findMany({
            where: {
                userId: recipientUserId,
                channelId: { in: channelIds },
                mutedAt: null,
                bannedAt: null,
            },
            select: { channelId: true },
            take: MAX_RECHECK_ITEMS,
        }),
        prisma.channelPost.findMany({
            where: {
                id: { in: postIds },
                deletedAt: null,
                removedByModerationAt: null,
                autoHiddenAt: null,
                authorUserId: { not: recipientUserId },
            },
            select: { id: true, channelId: true, authorUserId: true },
            take: MAX_RECHECK_ITEMS,
        }),
        prisma.conversation.findMany({
            where: {
                id: { in: conversationIds },
                state: { not: 'DECLINED' },
                participants: { some: { userId: recipientUserId, leftAt: null } },
            },
            select: { id: true, state: true, participants: { select: { userId: true } } },
            take: MAX_RECHECK_ITEMS,
        }),
        // Only a message KNOWN to be retracted is dropped: an instant that
        // matches nothing belongs to a row from an older image.
        prisma.directMessage.findMany({
            where: {
                conversationId: { in: conversationIds },
                createdAt: { in: instants },
                deletedAt: { not: null },
            },
            select: { conversationId: true, createdAt: true },
            take: MAX_RECHECK_ITEMS,
        }),
    ]);

    const blocked = await blockedAmong(prisma, recipientUserId, [
        ...new Set([
            ...posts.map((p) => p.authorUserId),
            ...conversations.flatMap((c) => c.participants.map((p) => p.userId)),
        ]),
    ]);

    const reachable = new Set(memberships.map((m) => m.channelId));
    const postById = new Map(posts.map((p) => [p.id, p]));
    const conversationById = new Map(conversations.map((c) => [c.id, c]));
    const gone = new Set(retracted.map((m) => at(m.conversationId, m.createdAt)));

    const dropReason = (item: PushItem): PushDropReason | null => {
        if (isPost(item)) {
            if (flags['social.channels'] !== true) return 'flag';
            if (!reachable.has(item.channelId!)) return 'not_reachable';
            const post = postById.get(item.postId!);
            if (!post || post.channelId !== item.channelId) return 'gone';
            return blocked.has(post.authorUserId) ? 'blocked' : null;
        }
        if (isMessage(item)) {
            if (flags['social.direct-messages'] !== true) return 'flag';
            const conversation = conversationById.get(item.conversationId!);
            if (!conversation) return 'not_reachable';
            if (item.occurredAt && gone.has(at(conversation.id, item.occurredAt))) return 'gone';
            return conversation.participants.some((p) => blocked.has(p.userId)) ? 'blocked' : null;
        }
        return item.path?.startsWith('/channels/') && flags['social.channels'] !== true
            ? 'flag'
            : null;
    };

    const kept: T[] = [];
    const dropped: PushRecheck<T>['dropped'] = {};
    for (const item of items) {
        const reason = dropReason(item);
        if (reason === null) kept.push(item);
        else dropped[reason] = (dropped[reason] ?? 0) + 1;
    }
    return {
        kept,
        dropped,
        acceptedConversationIds: new Set(
            conversations.filter((c) => c.state === 'ACCEPTED').map((c) => c.id),
        ),
    };
}
