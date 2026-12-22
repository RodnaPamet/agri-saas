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
 * `SET channel-push:<recipient>:<channel> 1 EX 30 NX` before enqueuing a
 * `person-push-send`. The first push in the window wins the key; every later
 * one in the same 30 s finds it held and is skipped. The SSE half is NOT
 * throttled — an open app should still refresh on every post, and that costs
 * no interruption.
 *
 * Per CHANNEL, not per (channel, reason): a mention and a reply in the same
 * channel inside 30 s are still one interruption the ruling caps.
 *
 * ## It fails OPEN
 *
 * No Redis, a Redis error or a slow Redis all answer "send": a missed throttle
 * costs one extra push, a failed push costs the message. The wait is bounded
 * at `CLAIM_TIMEOUT_MS` because the claim runs inside the post's after-commit
 * drain, which the response awaits — the client's 5 s command timeout would
 * otherwise be paid by the person posting.
 *
 * The DURABLE instance (`getRedis`), not the evicting cache: this is a
 * rate-limit-shaped key, and `cache-redis-boundary` keeps those off LRU.
 */
import type Redis from 'ioredis';

import { logger } from '@/lib/observability/logger';
import { getRedis } from '@/lib/redis';

/** The window. The ruling's number — change it here only. */
export const CHANNEL_PUSH_THROTTLE_SECONDS = 30;

/** How long a claim may wait for Redis before failing open. */
export const CLAIM_TIMEOUT_MS = 250;

export function channelPushThrottleKey(recipientUserId: string, channelId: string): string {
    return `channel-push:${recipientUserId}:${channelId}`;
}

type Claimer = Pick<Redis, 'set'>;

/**
 * True when this push may be sent (and the window is now taken); false when
 * another push to the same person from the same channel went out in the last
 * 30 seconds.
 */
export async function claimChannelPushSlot(
    recipientUserId: string,
    channelId: string,
    client: Claimer | null = getRedis(),
): Promise<boolean> {
    if (!client) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const claim = client.set(
            channelPushThrottleKey(recipientUserId, channelId),
            '1',
            'EX',
            CHANNEL_PUSH_THROTTLE_SECONDS,
            'NX',
        );
        const timeout = new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), CLAIM_TIMEOUT_MS);
        });
        const result = await Promise.race([claim, timeout]);
        if (result === 'timeout') {
            // The late answer is dropped; an unhandled rejection must not be.
            claim.catch(() => undefined);
            logger.warn('channel.push_throttle_unavailable', {
                component: 'channels',
                reason: 'timeout',
            });
            return true;
        }
        return result === 'OK';
    } catch (err) {
        logger.warn('channel.push_throttle_unavailable', {
            component: 'channels',
            reason: 'error',
            error: err instanceof Error ? err.message : String(err),
        });
        return true;
    } finally {
        if (timer) clearTimeout(timer);
    }
}
