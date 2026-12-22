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
 *   - its author is not in a block relationship with the person, in either
 *     direction — `blockedAmong`, the same bidirectional predicate the
 *     producer uses, because a push is CONTACT (#3065).
 *
 * If nothing survives, nothing is sent. Quiet hours are decided by
 * `runPersonPushSend` (`trailing: true` never writes a deferral row: each held
 * event wrote its own when it ran as a `throttled` send).
 *
 * ## It takes the NEXT window
 *
 * The trailing push is itself a push from this channel, so it claims the slot
 * like any other. If a new event already claimed it, that event's push has
 * told the person about this channel, and this one stands down rather than
 * buzzing the phone twice in a few seconds.
 *
 * ## What it says
 *
 * «Има още за Вас в {channel}.» — and it opens «За Вас», which lists the
 * mentions and replies themselves, rather than one post: it covers several.
 * Catalogue copy only, per `push-payload-carries-no-free-text`.
 */
import { runPersonPushSend } from '@/app-layer/jobs/person-push-send';
import { blockedAmong } from '@/app-layer/usecases/person-blocks';
import {
    claimChannelPushSlot,
    takeHeldChannelPushes,
} from '@/lib/channels/push-throttle';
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
    | 'nothing_held'
    | 'held_unreadable'
    | 'not_reachable'
    | 'nothing_left'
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

    const held = await takeHeldChannelPushes(recipientUserId, channelId, windowId);
    const done = (outcome: ChannelPushTrailingOutcome, delivered = 0): ChannelPushTrailingResult => {
        logger.info('channel.push_trailing', {
            component: 'channels',
            channelId,
            held: held?.length ?? 0,
            outcome,
        });
        return { held: held?.length ?? 0, delivered, outcome };
    };
    if (held === null) return done('held_unreadable');
    if (held.length === 0) return done('nothing_held');

    const [membership, posts] = await Promise.all([
        prisma.channelMembership.findFirst({
            where: {
                channelId,
                userId: recipientUserId,
                mutedAt: null,
                bannedAt: null,
            },
            select: { channel: { select: { nameBg: true, nameEn: true } } },
        }),
        prisma.channelPost.findMany({
            where: {
                id: { in: held.slice(0, MAX_HELD_POSTS) },
                channelId,
                deletedAt: null,
                removedByModerationAt: null,
                autoHiddenAt: null,
            },
            select: { authorUserId: true },
            take: MAX_HELD_POSTS,
        }),
    ]);
    if (!membership) return done('not_reachable');

    const authors = [...new Set(posts.map((p) => p.authorUserId))];
    const blocked = await blockedAmong(prisma, recipientUserId, authors);
    if (!authors.some((a) => a !== recipientUserId && !blocked.has(a))) {
        return done('nothing_left');
    }

    const claim = await claimChannelPushSlot(recipientUserId, channelId);
    if (!claim.send) return done('superseded');

    const user = await prisma.user.findUnique({
        where: { id: recipientUserId },
        select: { uiLanguage: true },
    });
    const locale = resolveRecipientLocale(user?.uiLanguage);
    const channelName = locale === 'bg' ? membership.channel.nameBg : membership.channel.nameEn;
    const r = await runPersonPushSend({
        recipientUserId,
        title: await translateFor(locale, 'notifications.social.channelMore.title'),
        body: await translateFor(locale, 'notifications.social.channelMore.pushBody', {
            channel: channelName,
        }),
        farmRelativePath: '/channels/for-you',
        collapseKey: `channel-${channelId}-more`,
        trailing: true,
    });
    return done(r.delivered > 0 ? 'sent' : 'not_delivered', r.delivered > 0 ? 1 : 0);
}
