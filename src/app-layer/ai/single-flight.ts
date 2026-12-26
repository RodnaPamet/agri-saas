/**
 * One paid call at a time for work whose answer is shared.
 *
 * A read-through cache does not stop requests that arrive together while it is
 * empty: each misses and each pays. This is a short Redis lock around the miss.
 *
 * It lives on the DURABLE Redis (`getRedis`), because an evicted lock is no
 * lock. Redis absent or failing means `acquired: true`: the work runs as it
 * did before the lock existed, and is never refused for want of one.
 */
import { randomUUID } from 'node:crypto';

import { logger } from '@/lib/observability/logger';
import { getRedis } from '@/lib/redis';

export interface Flight {
    /** False only when somebody else is known to be doing this work now. */
    acquired: boolean;
    release: () => Promise<void>;
}

export async function takeFlight(key: string, ttlSeconds: number): Promise<Flight> {
    const redis = getRedis();
    const none = async () => undefined;
    if (!redis) return { acquired: true, release: none };

    const lockKey = `flight:${key}`;
    const token = randomUUID();
    try {
        const taken = await redis.set(lockKey, token, 'EX', ttlSeconds, 'NX');
        if (!taken) return { acquired: false, release: none };
    } catch (err) {
        logger.warn('single-flight lock unavailable; proceeding without it', {
            component: 'ai.single-flight',
            error: err instanceof Error ? err.message : String(err),
        });
        return { acquired: true, release: none };
    }
    return {
        acquired: true,
        release: async () => {
            try {
                // Only our own: work that outlived the TTL must not free the
                // lock its successor holds.
                if ((await redis.get(lockKey)) === token) await redis.del(lockKey);
            } catch {
                // It expires by itself.
            }
        },
    };
}

/** How often, and how many times, a request looks for the answer being written. */
const LOOK_MS = 1_500;
const LOOKS = 10;

/**
 * Wait up to 15 seconds for the holder's answer. Null when none came, which
 * the caller says in its own words rather than paying for a second one.
 */
export async function awaitFlight<T>(look: () => Promise<T | null>): Promise<T | null> {
    for (let i = 0; i < LOOKS; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, LOOK_MS));
        const answer = await look();
        if (answer !== null) return answer;
    }
    return null;
}

/** Remember that `key` was paid for and gave nothing usable. */
export async function rememberFailure(key: string, ttlSeconds: number): Promise<void> {
    try {
        await getRedis()?.set(`failed:${key}`, '1', 'EX', ttlSeconds);
    } catch {
        // Unremembered, so the next request tries again, as before.
    }
}

export async function failedRecently(key: string): Promise<boolean> {
    try {
        return Boolean(await getRedis()?.get(`failed:${key}`));
    } catch {
        return false;
    }
}
