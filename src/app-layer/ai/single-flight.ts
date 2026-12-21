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
