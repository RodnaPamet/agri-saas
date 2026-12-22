/**
 * The end of a channel push window — owner ruling 2026-12-21.
 *
 * A person gets at most one push per channel per 30 s
 * (`@/lib/channels/push-throttle`). The events a window held back are noted
 * in a per-window Redis set, and the producer schedules this job ONCE per
 * (person, channel, window) for the moment the window closes. Without it a
 * held event was lost for good: A mentions you at 0 s, B answers your
 * question at 8 s, and nothing ever told you about B.
 *
 * ## What it re-checks, and why at SEND time
 *
 * Thirty seconds is long enough for every fact the producer checked to change,
 * so each one is asked again here:
 *
 *   - the person is still a member, and not muted or banned;
 *   - each held post is still visible (not retracted, removed or auto-hidden);
 *   - a top-level post has not already been READ (the membership's `lastReadAt`;
 *     replies are not in the feed, so the cursor says nothing about them);
 *   - its author is not in a block relationship with the person, in either
 *     direction — `blockedAmong`, the same bidirectional predicate the
 *     producer uses, because a push is CONTACT (#3065).
 *
 * If nothing survives, nothing is sent.
 *
 * ## Quiet hours
 *
 * A window that closes after 22:00 may hold events from before it, when the
 * held event's own `throttled` send found no quiet hours and recorded nothing.
 * So in quiet hours this job writes a `PersonPushDeferral` row for every
 * surviving held post that does not have one yet — through `holdPersonPushes`,
 * the same writer `person-push-send` uses — and nothing is sent.
 *
 * ## It takes the NEXT window
 *
 * By day the trailing push is itself a push from this channel, so it claims
 * the slot like any other — under an id unique to this ATTEMPT and
 * recognisable as this window's (`trailingWindowIdFor`). If a NEW event
 * already claimed it, that event's
 * push told the person about ITS post, not about these: so these are noted
 * against the open window and its trailing job is scheduled, and only then is
 * the old set cleared. A note or an enqueue that fails throws, keeping the
 * set. Dropping them instead (as this did until 2026-12-22) lost a reply held
 * between two mentions, which main had announced with its own push.
 *
 * The carry is one SADD, and it throws if the target window closed before it
 * was written (its job may have run already). If the open window is the one
 * being drained, the job ran early: it throws rather than carry posts into
 * the set it is about to clear. If the open window is an EARLIER attempt of
 * this job (its release was lost) and no sent marker exists, nobody was told,
 * so it sends.
 *
 * ## Retry-safe: read, act, THEN clear
 *
 * The held set is read without clearing it and cleared only once the run has
 * acted. An unreadable set THROWS (never "nothing held"), so the job retries.
 *   - A successful send writes a SENT marker for the drained window (2 h).
 *     A retry checks it first and stands down. The window id is NOT proof of
 *     a send: a failed send gives its window back, and a retry more than 30 s
 *     later finds no window at all. A marker that cannot be written costs at
 *     most one repeated «Има още» under the same collapse key.
 *   - A send that throws gives its window back before rethrowing. The locale
 *     lookup runs BEFORE the claim, so only the send is inside that window.
 *   - Worker-side Redis calls wait up to 5 s, not the request path's 250 ms:
 *     a timed-out release or clear here costs a lost window or a retry.
 *   - A send that finds quiet hours began in the meantime (the 22:00
 *     instant) sent nothing and recorded nothing, so it THROWS; the retry
 *     takes the night branch and writes the rows.
 *   - The clear removes the members this run READ (SREM), never the key, so
 *     a post noted after the read is not wiped unannounced.
 *   - At night the summary is enqueued even when every row already exists:
 *     the id dedupes it, and a retry after a failed enqueue needs it.
 *
 * ## Already in the summary
 *
 * A post that already has a `PersonPushDeferral` row belongs to the 06:00
 * summary, so by day it is not told again: a window that straddles 06:00
 * would otherwise give the summary AND «Има още» about the same post. And
 * the read cursor covers top-level posts only, because the feed never shows
 * replies.
 *
 * ## What it says
 *
 * «Има още за Вас в {channel}.» — and it opens «За Вас», which lists the
 * mentions and replies themselves, rather than one post: it covers several.
 * Catalogue copy only, per `push-payload-carries-no-free-text`.
 */
import { holdPersonPushes, runPersonPushSend } from '@/app-layer/jobs/person-push-send';
import type { PersonPushSubject } from '@/app-layer/jobs/types';
import { resolvePersonDelivery } from '@/app-layer/notifications/person-delivery';
import { blockedAmong } from '@/app-layer/usecases/person-blocks';
import { jobIdFor } from '@/app-layer/jobs/job-id';
import { enqueue } from '@/app-layer/jobs/queue';
import {
    TRAILING_PUSH_GRACE_MS,
    WORKER_TIMEOUT_MS,
    claimChannelPushSlot,
    clearHeldChannelPushes,
    isTrailingAttemptOf,
    markChannelPushSent,
    noteHeldChannelPushes,
    readHeldChannelPushes,
    releaseChannelPushSlot,
    trailingWindowIdFor,
    wasChannelPushSent,
} from '@/lib/channels/push-throttle';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';

export interface ChannelPushTrailingInput {
    recipientUserId: string;
    channelId: string;
    windowId: string;
}

export type ChannelPushTrailingOutcome =
    | 'sent'
    | 'not_delivered'
    | 'held_for_quiet_hours'
    | 'nothing_held'
    | 'not_reachable'
    | 'nothing_left'
    | 'carried_forward'
    | 'superseded';

export interface ChannelPushTrailingResult {
    held: number;
    delivered: number;
    outcome: ChannelPushTrailingOutcome;
}

/** A window cannot hold more than a few dozen posts; this bounds the read. */
const MAX_HELD_POSTS = 200;

export async function runChannelPushTrailing(
    input: ChannelPushTrailingInput,
): Promise<ChannelPushTrailingResult> {
    const { recipientUserId, channelId, windowId } = input;

    // Throws when Redis cannot answer, so the job is retried.
    const held = (await readHeldChannelPushes(recipientUserId, channelId, windowId))
        .slice(0, MAX_HELD_POSTS);
    const outcome = await decide(input, held);
    // Only the posts this run READ — a post noted after the read stays.
    await clearHeldChannelPushes(recipientUserId, channelId, windowId, held);

    logger.info('channel.push_trailing', {
        component: 'channels',
        channelId,
        held: held.length,
        outcome: outcome.outcome,
    });
    return { held: held.length, ...outcome };
}

async function decide(
    { recipientUserId, channelId, windowId }: ChannelPushTrailingInput,
    held: ReadonlyArray<{ postId: string; reason: 'mention' | 'reply' }>,
): Promise<{ delivered: number; outcome: ChannelPushTrailingOutcome }> {
    if (held.length === 0) return { delivered: 0, outcome: 'nothing_held' };

    // A previous attempt already SENT for this window (only its clear, or
    // its result, was lost). The marker is the only proof of that: a window
    // id is not, because a failed send gives its window back. Asked before
    // anything else — before the night branch, the claim and any carry.
    if (await wasChannelPushSent(recipientUserId, channelId, windowId)) {
        return { delivered: 0, outcome: 'superseded' };
    }

    const [membership, posts] = await Promise.all([
        prisma.channelMembership.findFirst({
            where: {
                channelId,
                userId: recipientUserId,
                mutedAt: null,
                bannedAt: null,
            },
            select: {
                lastReadAt: true,
                channel: { select: { nameBg: true, nameEn: true } },
            },
        }),
        prisma.channelPost.findMany({
            where: {
                id: { in: held.map((h) => h.postId) },
                channelId,
                deletedAt: null,
                removedByModerationAt: null,
                autoHiddenAt: null,
            },
            select: { id: true, authorUserId: true, createdAt: true, parentPostId: true },
            take: MAX_HELD_POSTS,
        }),
    ]);
    if (!membership) return { delivered: 0, outcome: 'not_reachable' };

    // The read cursor covers TOP-LEVEL posts only: the feed never shows
    // replies, so opening the channel says nothing about a held reply.
    const lastReadAt = membership.lastReadAt;
    const unread = posts.filter(
        (p) => p.parentPostId !== null || !lastReadAt || p.createdAt > lastReadAt,
    );
    const blocked = await blockedAmong(
        prisma,
        recipientUserId,
        [...new Set(unread.map((p) => p.authorUserId))],
    );
    const surviving = new Set(
        unread
            .filter((p) => p.authorUserId !== recipientUserId && !blocked.has(p.authorUserId))
            .map((p) => p.id),
    );
    if (surviving.size === 0) return { delivered: 0, outcome: 'nothing_left' };

    // Asked BEFORE the day/night branch: a post that already has a deferral
    // row is the 06:00 summary's. By day that matters for a window straddling
    // 06:00 — without it the person gets the summary AND «Има още» about the
    // same post. At night it decides which rows are still missing.
    const existing = await runWithoutRls({ reason: 'person-push-deferral' }, (db) =>
        db.personPushDeferral.findMany({
            where: { recipientUserId, postId: { in: [...surviving] } },
            select: { postId: true },
            take: MAX_HELD_POSTS,
        }),
    );
    const recorded = new Set(existing.map((r) => r.postId));

    const decision = await resolvePersonDelivery(recipientUserId, new Date());
    if (decision.deferral !== null) {
        // Rows only for posts that have none yet: an event held after 22:00
        // wrote its own when its `throttled` send ran, one held before 22:00
        // did not. The summary is enqueued EVEN when every row exists — the
        // id dedupes it, and a retry after a failed enqueue needs it.
        const subjects: PersonPushSubject[] = held
            .filter((h) => surviving.has(h.postId) && !recorded.has(h.postId))
            .map((h) => ({
                kind: h.reason === 'mention' ? 'CHANNEL_MENTION' : 'CHANNEL_REPLY',
                channelId,
                postId: h.postId,
            }));
        await holdPersonPushes(recipientUserId, subjects, decision.deferral);
        return { delivered: 0, outcome: 'held_for_quiet_hours' };
    }

    if ([...surviving].every((id) => recorded.has(id))) {
        return { delivered: 0, outcome: 'nothing_left' };
    }

    // Everything that can fail on its own is asked BEFORE the claim, so a
    // claimed window is held only across the send itself.
    const user = await prisma.user.findUnique({
        where: { id: recipientUserId },
        select: { uiLanguage: true },
    });
    const locale = resolveRecipientLocale(user?.uiLanguage);
    const channelName = locale === 'bg' ? membership.channel.nameBg : membership.channel.nameEn;
    const title = await translateFor(locale, 'notifications.social.channelMore.title');
    const pushBody = await translateFor(locale, 'notifications.social.channelMore.pushBody', {
        channel: channelName,
    });
    const send = async () => {
        const r = await runPersonPushSend({
            recipientUserId,
            title,
            body: pushBody,
            farmRelativePath: '/channels/for-you',
            collapseKey: `channel-${channelId}-more`,
            trailing: true,
        });
        if (r.quietHoursBegan) {
            // 22:00 fell between this run's check and the send: nothing was
            // sent and nothing recorded. Throwing keeps the set, and the
            // retry takes the night branch above.
            throw new Error('channel push trailing: quiet hours began before the send');
        }
        if (r.delivered > 0) {
            // Best-effort: without it a retry may repeat «Има още» once, under
            // the same collapse key.
            await markChannelPushSent(recipientUserId, channelId, windowId);
            return { delivered: 1, outcome: 'sent' as const };
        }
        return { delivered: 0, outcome: 'not_delivered' as const };
    };

    // One attempt, one window id — unique, recognisably this window's.
    const attemptWindowId = trailingWindowIdFor(windowId);
    const claimedAt = Date.now();
    const claim = await claimChannelPushSlot(recipientUserId, channelId, undefined, {
        windowId: attemptWindowId,
        timeoutMs: WORKER_TIMEOUT_MS,
    });
    if (!claim.send) {
        // The window this job drains is STILL open: it ran early. Carrying
        // into its own set and clearing it would lose the posts. Retry.
        if (claim.windowId === windowId) {
            throw new Error('channel push trailing: the drained window is still open');
        }
        // An EARLIER attempt of this job holds the window and the marker says
        // it did not send (its release was lost). Nobody was told: send now.
        if (isTrailingAttemptOf(claim.windowId, windowId)) return send();
        // A NEW event pushed and opened the next window. That push told the
        // person about ITS post, not about these — so these are carried into
        // the open window, and its trailing job announces them. Dropping them
        // here was a regression against main, where each got a push.
        // Any failure throws: the set is not cleared, and the job retries.
        const carry = held.filter((h) => surviving.has(h.postId) && !recorded.has(h.postId));
        const noted = await noteHeldChannelPushes(recipientUserId, channelId, claim.windowId, carry);
        if (!noted) throw new Error('channel push trailing: could not carry the held posts forward');
        // Written after its window closed, the carry may sit in a set whose
        // own trailing job has already run. Retry rather than trust it.
        if (Date.now() >= claimedAt + claim.endsInMs) {
            throw new Error('channel push trailing: the window closed before the carry was written');
        }
        await enqueue(
            'channel-push-trailing',
            { recipientUserId, channelId, windowId: claim.windowId },
            {
                jobId: jobIdFor('channel-push-trailing', recipientUserId, channelId, claim.windowId),
                delay: claim.endsInMs + TRAILING_PUSH_GRACE_MS,
            },
        );
        return { delivered: 0, outcome: 'carried_forward' };
    }

    try {
        return await send();
    } catch (err) {
        // Give the window back before the retry, so the next event is not
        // held behind a push that never went. If the release is lost the
        // retry still sends: it recognises this attempt's id and finds no
        // sent marker.
        if (claim.windowId) {
            await releaseChannelPushSlot(recipientUserId, channelId, claim.windowId, undefined, WORKER_TIMEOUT_MS);
        }
        throw err;
    }
}
