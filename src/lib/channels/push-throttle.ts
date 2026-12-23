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
 * recorded in a per-window set (`noteHeldChannelPush`), with its reason, and
 * the producer schedules ONE trailing push for the end of the window,
 * deduplicated by the window's id. `channel-push-trailing` reads the set,
 * re-checks mute, ban, block, visibility and the read cursor, and then either
 * takes the NEXT window's slot and says "there is more in {channel}", or — in
 * quiet hours — writes the deferral rows a held event does not have yet. It
 * clears the set only after acting, so a failed run is retried.
 *
 * ## The posting side fails OPEN; the worker side does not
 *
 * On the side of the person POSTING, no Redis, a Redis error or a slow Redis all answer "send": a missed throttle
 * costs one extra push, a failed push costs the message. Every wait is bounded
 * at `CLAIM_TIMEOUT_MS` because the claim runs inside the post's after-commit
 * drain, which the response awaits — the client's 5 s command timeout would
 * otherwise be paid by the person posting. A held event whose note cannot be
 * written is SENT, for the same reason: unrecorded, nothing would ever tell
 * the person about it.
 *
 * The trailing job is the opposite: its calls wait up to `WORKER_TIMEOUT_MS`
 * and THROW on an unreadable Redis, so the job is retried rather than guessing
 * what was held or whether it was already sent.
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
 * How long a WORKER-side call (the trailing job's read, clear, carry, claim
 * and marker) may wait. The request path's 250 ms exists so a post's
 * response never waits on a slow Redis; the worker has no such caller, and a
 * timed-out clear or release there costs a retry or a lost window.
 */
export const WORKER_TIMEOUT_MS = 5_000;

/**
 * How long a "this window's trailing push was SENT" marker lives. Well past
 * the job's own retry backoff, so a retry minutes later still finds it.
 */
export const SENT_MARKER_TTL_MS = 2 * 60 * 60 * 1000;

/**
 * How long a window's held set survives: 24 hours. An expired set reads as
 * "nothing held" and the trailing job then SUCCEEDS having told nobody, so the
 * TTL must outlast any realistic worker or Redis outage, not merely a busy
 * queue. It was 10 minutes, which lost the events of any longer outage
 * silently. The trailing job clears the set itself once it has acted.
 */
export const HELD_SET_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long after a window closes its trailing push runs — enough that the
 * trailing push's own claim finds the window gone rather than racing the TTL.
 */
export const TRAILING_PUSH_GRACE_MS = 500;

export function channelPushThrottleKey(recipientUserId: string, channelId: string): string {
    return `channel-push:${recipientUserId}:${channelId}`;
}

export function channelPushSentKey(
    recipientUserId: string,
    channelId: string,
    drainedWindowId: string,
): string {
    return `channel-push-sent:${recipientUserId}:${channelId}:${drainedWindowId}`;
}

export function channelPushHeldKey(
    recipientUserId: string,
    channelId: string,
    windowId: string,
): string {
    return `channel-push-held:${recipientUserId}:${channelId}:${windowId}`;
}

type ThrottleClient = Pick<Redis, 'set' | 'get' | 'del' | 'multi' | 'smembers' | 'srem' | 'exists'>;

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

/** Race `p` against `ms`; a late rejection is swallowed. */
async function bounded<T>(p: Promise<T>, ms: number = CLAIM_TIMEOUT_MS): Promise<T | 'timeout'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), ms);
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
    opts: {
        /**
         * The id to open the window under. Omitted, a fresh one. The trailing
         * job passes `trailingWindowIdFor(drained)` — unique per ATTEMPT, and
         * recognisable as belonging to the window it drains.
         */
        windowId?: string;
        /** Omitted, the request path's limit. */
        timeoutMs?: number;
    } = {},
): Promise<ChannelPushClaim> {
    if (!client) return SEND_UNTHROTTLED;
    const key = channelPushThrottleKey(recipientUserId, channelId);
    const ms = opts.timeoutMs ?? CLAIM_TIMEOUT_MS;
    try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
            const windowId = opts.windowId ?? newWindowId();
            const won = await bounded(
                client.set(key, windowId, 'EX', CHANNEL_PUSH_THROTTLE_SECONDS, 'NX'),
                ms,
            );
            if (won === 'timeout') {
                unavailable('claim', 'timeout');
                return SEND_UNTHROTTLED;
            }
            if (won === 'OK') return { send: true, windowId };

            const open = await bounded(client.multi().get(key).pttl(key).exec(), ms);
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
 * The window id ONE ATTEMPT of a trailing job claims under: `<drained>.t.<hex>`.
 *
 * Unique per attempt, so a window reopened by a retry never reuses an id —
 * an id names a held set and a trailing jobId, and a reused one would make a
 * new window's job collide with a finished one. It is NOT proof that the push
 * was sent (a failed send gives the window back); the sent marker is.
 */
export function trailingWindowIdFor(drainedWindowId: string): string {
    return `${drainedWindowId}.t.${randomBytes(6).toString('hex')}`;
}

/** Whether `openWindowId` is an attempt of the trailing job for `drained`. */
export function isTrailingAttemptOf(openWindowId: string, drainedWindowId: string): boolean {
    const prefix = `${drainedWindowId}.t.`;
    return openWindowId.startsWith(prefix) && /^[0-9a-f]+$/.test(openWindowId.slice(prefix.length));
}

/**
 * Record that the trailing push for `drainedWindowId` was SENT. Best-effort:
 * a marker that cannot be written costs at most one repeated «Има още» under
 * the same collapse key, which replaces the first on the phone.
 */
export async function markChannelPushSent(
    recipientUserId: string,
    channelId: string,
    drainedWindowId: string,
    client: ThrottleClient | null = getRedis(),
): Promise<boolean> {
    if (!client) return false;
    try {
        const r = await bounded(
            client.set(channelPushSentKey(recipientUserId, channelId, drainedWindowId), '1', 'PX', SENT_MARKER_TTL_MS),
            WORKER_TIMEOUT_MS,
        );
        if (r === 'timeout') {
            unavailable('mark-sent', 'timeout');
            return false;
        }
        return r === 'OK';
    } catch (err) {
        unavailable('mark-sent', 'error', err);
        return false;
    }
}

/**
 * Whether the trailing push for `drainedWindowId` was already sent. THROWS
 * when Redis cannot answer: "no" would send twice, and the job retries.
 */
export async function wasChannelPushSent(
    recipientUserId: string,
    channelId: string,
    drainedWindowId: string,
    client: ThrottleClient | null = getRedis(),
): Promise<boolean> {
    if (!client) throw new Error('channel push sent marker: no Redis');
    const r = await bounded(
        client.exists(channelPushSentKey(recipientUserId, channelId, drainedWindowId)),
        WORKER_TIMEOUT_MS,
    );
    if (r === 'timeout') throw new Error('channel push sent marker: Redis timed out');
    return r > 0;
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
    timeoutMs: number = CLAIM_TIMEOUT_MS,
): Promise<void> {
    if (!client) return;
    const key = channelPushThrottleKey(recipientUserId, channelId);
    try {
        const current = await bounded(client.get(key), timeoutMs);
        if (current === 'timeout') return unavailable('release', 'timeout');
        if (current === windowId) await bounded(client.del(key), timeoutMs);
    } catch (err) {
        unavailable('release', 'error', err);
    }
}

/** Why a held post concerns the person — the deferral row's kind needs it. */
export type HeldChannelPushReason = 'mention' | 'reply';

export interface HeldChannelPush {
    postId: string;
    reason: HeldChannelPushReason;
}

function encodeHeld(h: HeldChannelPush): string {
    return `${h.reason}|${h.postId}`;
}

function decodeHeld(member: string): HeldChannelPush | null {
    const [reason, postId] = member.split('|');
    if ((reason === 'mention' || reason === 'reply') && postId) return { reason, postId };
    return null;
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
    held: HeldChannelPush,
    client: ThrottleClient | null = getRedis(),
): Promise<boolean> {
    if (!client) return false;
    const key = channelPushHeldKey(recipientUserId, channelId, windowId);
    try {
        const r = await bounded(
            client.multi().sadd(key, encodeHeld(held)).pexpire(key, HELD_SET_TTL_MS).exec(),
        );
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
 * Record SEVERAL held posts against a window in one SADD — the trailing job's
 * carry, which must land all or nothing. Worker-side limit. False when it
 * could not be recorded; the caller throws.
 */
export async function noteHeldChannelPushes(
    recipientUserId: string,
    channelId: string,
    windowId: string,
    held: ReadonlyArray<HeldChannelPush>,
    client: ThrottleClient | null = getRedis(),
): Promise<boolean> {
    if (held.length === 0) return true;
    if (!client) return false;
    const key = channelPushHeldKey(recipientUserId, channelId, windowId);
    try {
        const r = await bounded(
            client.multi().sadd(key, ...held.map(encodeHeld)).pexpire(key, HELD_SET_TTL_MS).exec(),
            WORKER_TIMEOUT_MS,
        );
        if (r === 'timeout') {
            unavailable('carry-held', 'timeout');
            return false;
        }
        return Array.isArray(r) && r.every(([err]) => err === null);
    } catch (err) {
        unavailable('carry-held', 'error', err);
        return false;
    }
}

/**
 * Read a window's held posts WITHOUT clearing them, so a run that fails
 * part-way can be retried and still find them. THROWS when Redis cannot
 * answer: an empty answer would read as "nothing was held" and the job would
 * succeed having told nobody, while a throw is retried.
 */
export async function readHeldChannelPushes(
    recipientUserId: string,
    channelId: string,
    windowId: string,
    client: ThrottleClient | null = getRedis(),
): Promise<HeldChannelPush[]> {
    if (!client) throw new Error('channel push held set: no Redis');
    const key = channelPushHeldKey(recipientUserId, channelId, windowId);
    const r = await bounded(client.smembers(key), WORKER_TIMEOUT_MS);
    if (r === 'timeout') throw new Error('channel push held set: Redis timed out');
    return r.map(decodeHeld).filter((h): h is HeldChannelPush => h !== null);
}

/**
 * Remove the posts the run READ and acted on — SREM of exactly those, never a
 * DEL of the key. An event noted against the window after the read (a slow
 * producer) stays, and is not wiped unannounced. Throws on failure.
 */
export async function clearHeldChannelPushes(
    recipientUserId: string,
    channelId: string,
    windowId: string,
    read: ReadonlyArray<HeldChannelPush>,
    client: ThrottleClient | null = getRedis(),
): Promise<void> {
    if (read.length === 0) return;
    if (!client) throw new Error('channel push held set: no Redis');
    const r = await bounded(
        client.srem(channelPushHeldKey(recipientUserId, channelId, windowId), ...read.map(encodeHeld)),
        WORKER_TIMEOUT_MS,
    );
    if (r === 'timeout') throw new Error('channel push held set: Redis timed out');
}
