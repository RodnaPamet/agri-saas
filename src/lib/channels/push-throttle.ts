/**
 * At most ONE channel push per person per channel per 30 seconds — the P9
 * standing rule, owner ruling 2026-12-21.
 *
 * Until this, the only bounds on a busy channel's pushes were the banner
 * replacement (`collapseKey` per channel and reason) and the 20 posts/min
 * `CHANNEL_POST_LIMIT`. Banner replacement stops a column of banners stacking,
 * but every one still buzzes the phone; a thread where five people answer one
 * question in a minute was five interruptions to the asker.
 *
 * ## The mechanism
 *
 * `SET channel-push:<recipient>:<channel> <windowId> EX 30 NX` before
 * enqueuing a `person-push-send`. The first push in the window wins the key;
 * every later one in the same 30 s finds it held. The SSE half is NOT
 * throttled — an open app should still refresh on every post, and that costs
 * no interruption.
 *
 * Per CHANNEL, not per (channel, reason): a mention and a reply in the same
 * channel inside 30 s are still one interruption the ruling caps.
 *
 * ## A held event is HELD, not dropped
 *
 * The first version skipped a held event outright, and that lost it for good:
 * A mentions you at 0 s, B answers your question at 8 s, and you were never
 * told about B — while the unread badge's own docblock (and iOS's
 * `ChannelUnreadStore`) assume the push covers replies. So a held event is
 * recorded in a per-window set (`noteHeldChannelPush`), and the producer
 * schedules ONE trailing push for the end of the window, deduplicated by the
 * window's id. `channel-push-trailing` drains the set, re-checks mute, ban,
 * block and visibility, takes the NEXT window's slot and says "there is more
 * in {channel}". Quiet hours still get one `PersonPushDeferral` row per event,
 * because the held event's own `person-push-send` runs with `throttled: true`.
 *
 * ## It fails OPEN
 *
 * No Redis, a Redis error or a slow Redis all answer "send": a missed throttle
 * costs one extra push, a failed push costs the message. Every wait is bounded
 * at `CLAIM_TIMEOUT_MS` because the claim runs inside the post's after-commit
 * drain, which the response awaits — the client's 5 s command timeout would
 * otherwise be paid by the person posting. A held event whose note cannot be
 * written is SENT, for the same reason: unrecorded, nothing would ever tell
 * the person about it.
 *
 * The DURABLE instance (`getRedis`), not the evicting cache: this is a
 * rate-limit-shaped key, and `cache-redis-boundary` keeps those off LRU. An
 * evicted held-set would be a lost notification.
 */
import { randomBytes } from 'node:crypto';

import type Redis from 'ioredis';

import { logger } from '@/lib/observability/logger';
import { getRedis } from '@/lib/redis';

/** The window. The ruling's number — change it here only. */
export const CHANNEL_PUSH_THROTTLE_SECONDS = 30;

/** How long any throttle call may wait for Redis before failing open. */
export const CLAIM_TIMEOUT_MS = 250;

/**
 * How long a window's held set survives. Far longer than the window, because
 * the trailing job that drains it can sit in a busy push queue; far shorter
 * than anything a person would still want a push about.
 */
export const HELD_SET_TTL_MS = 10 * 60 * 1000;

/**
 * How long after a window closes its trailing push runs — enough that the
 * trailing push's own claim finds the window gone rather than racing the TTL.
 */
export const TRAILING_PUSH_GRACE_MS = 500;

export function channelPushThrottleKey(recipientUserId: string, channelId: string): string {
    return `channel-push:${recipientUserId}:${channelId}`;
}

export function channelPushHeldKey(
    recipientUserId: string,
    channelId: string,
    windowId: string,
): string {
    return `channel-push-held:${recipientUserId}:${channelId}:${windowId}`;
}

type ThrottleClient = Pick<Redis, 'set' | 'get' | 'del' | 'multi'>;

/**
 * The answer to "may this push go out now".
 *
 * `windowId` on a SEND is the window this push opened, or null when the claim
 * failed open and no window is held. On a HOLD it is the window that is
 * already open, and `endsInMs` is when it closes — the trailing push's delay.
 */
export type ChannelPushClaim =
    | { send: true; windowId: string | null }
    | { send: false; windowId: string; endsInMs: number };

const SEND_UNTHROTTLED: ChannelPushClaim = { send: true, windowId: null };

/** Race `p` against `CLAIM_TIMEOUT_MS`; a late rejection is swallowed. */
async function bounded<T>(p: Promise<T>): Promise<T | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), CLAIM_TIMEOUT_MS);
        });
        const result = await Promise.race([p, timeout]);
        // The late answer is dropped; an unhandled rejection must not be.
        if (result === 'timeout') p.catch(() => undefined);
        return result;
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function unavailable(op: string, reason: 'timeout' | 'error', err?: unknown): void {
    logger.warn('channel.push_throttle_unavailable', {
        component: 'channels',
        op,
        reason,
        ...(err === undefined
            ? {}
            : { error: err instanceof Error ? err.message : String(err) }),
    });
}

function newWindowId(): string {
    return `${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;
}

/**
 * Claim this person's push window for this channel.
 *
 * A lost claim reads the open window back (its id and how long it has left)
 * so the caller can hold the event against THAT window. If the window closed
 * between the two calls the claim is tried once more, rather than holding an
 * event against a window nobody will drain.
 */
export async function claimChannelPushSlot(
    recipientUserId: string,
    channelId: string,
    client: ThrottleClient | null = getRedis(),
): Promise<ChannelPushClaim> {
    if (!client) return SEND_UNTHROTTLED;
    const key = channelPushThrottleKey(recipientUserId, channelId);
    try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const windowId = newWindowId();
            const won = await bounded(
                client.set(key, windowId, 'EX', CHANNEL_PUSH_THROTTLE_SECONDS, 'NX'),
            );
            if (won === 'timeout') {
                unavailable('claim', 'timeout');
                return SEND_UNTHROTTLED;
            }
            if (won === 'OK') return { send: true, windowId };

            const open = await bounded(client.multi().get(key).pttl(key).exec());
            if (open === 'timeout') {
                unavailable('read-window', 'timeout');
                return SEND_UNTHROTTLED;
            }
            const openId = open?.[0]?.[1];
            const ttl = open?.[1]?.[1];
            if (typeof openId === 'string' && typeof ttl === 'number' && ttl > 0) {
                return { send: false, windowId: openId, endsInMs: ttl };
            }
            // Expired (or lost its TTL) between the two calls: try again.
        }
        return SEND_UNTHROTTLED;
    } catch (err) {
        unavailable('claim', 'error', err);
        return SEND_UNTHROTTLED;
    }
}

/**
 * Give a window back, so a push that never got enqueued does not hide the next
 * one for 30 s. Only the window this caller opened — a value check, so a late
 * release cannot delete somebody else's window.
 */
export async function releaseChannelPushSlot(
    recipientUserId: string,
    channelId: string,
    windowId: string,
    client: ThrottleClient | null = getRedis(),
): Promise<void> {
    if (!client) return;
    const key = channelPushThrottleKey(recipientUserId, channelId);
    try {
        const current = await bounded(client.get(key));
        if (current === 'timeout') return unavailable('release', 'timeout');
        if (current === windowId) await bounded(client.del(key));
    } catch (err) {
        unavailable('release', 'error', err);
    }
}

/**
 * Record a held event against its window. False when it could not be
 * recorded — the caller then SENDS, because an unrecorded hold is a lost
 * notification.
 */
export async function noteHeldChannelPush(
    recipientUserId: string,
    channelId: string,
    windowId: string,
    postId: string,
    client: ThrottleClient | null = getRedis(),
): Promise<boolean> {
    if (!client) return false;
    const key = channelPushHeldKey(recipientUserId, channelId, windowId);
    try {
        const r = await bounded(client.multi().sadd(key, postId).pexpire(key, HELD_SET_TTL_MS).exec());
        if (r === 'timeout') {
            unavailable('note-held', 'timeout');
            return false;
        }
        return Array.isArray(r) && r.every(([err]) => err === null);
    } catch (err) {
        unavailable('note-held', 'error', err);
        return false;
    }
}

/**
 * Read AND clear a window's held posts, in one transaction, so two runs of the
 * trailing job cannot both send. Null when Redis could not answer.
 */
export async function takeHeldChannelPushes(
    recipientUserId: string,
    channelId: string,
    windowId: string,
    client: ThrottleClient | null = getRedis(),
): Promise<string[] | null> {
    if (!client) return null;
    const key = channelPushHeldKey(recipientUserId, channelId, windowId);
    try {
        const r = await bounded(client.multi().smembers(key).del(key).exec());
        if (r === 'timeout') {
            unavailable('take-held', 'timeout');
            return null;
        }
        const members = r?.[0]?.[1];
        return Array.isArray(members) ? members.map(String) : null;
    } catch (err) {
        unavailable('take-held', 'error', err);
        return null;
    }
}
