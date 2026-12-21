/**
 * `getCacheRedis()` (P11.1) — the evicting cache client.
 *
 * Two properties carry the design, and both are executed here rather than
 * read off the source:
 *
 *   - UNSET falls back to the durable client, the SAME instance. That is what
 *     makes the split safe to merge before the VM has the second container.
 *   - SET gives a separate client that fails FAST. A cache that is down must
 *     cost a miss, not a request stalled behind an offline queue, so
 *     `enableOfflineQueue` is false and the command timeout is short.
 */
const constructed: Array<{ url: string; opts: Record<string, unknown> }> = [];

jest.mock('ioredis', () => {
    return jest.fn().mockImplementation((url: string, opts: Record<string, unknown>) => {
        constructed.push({ url, opts });
        return { on: jest.fn(), disconnect: jest.fn(), quit: jest.fn().mockResolvedValue('OK') };
    });
});
jest.mock('@/lib/observability/logger', () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { disconnectRedis, getCacheRedis, getRedis } from '@/lib/redis';

const saved = { url: process.env.REDIS_URL, cache: process.env.REDIS_CACHE_URL };

afterEach(async () => {
    await disconnectRedis();
    constructed.length = 0;
    process.env.REDIS_URL = saved.url;
    process.env.REDIS_CACHE_URL = saved.cache;
    if (saved.url === undefined) delete process.env.REDIS_URL;
    if (saved.cache === undefined) delete process.env.REDIS_CACHE_URL;
});

it('falls back to the durable client, the same instance, when REDIS_CACHE_URL is unset', () => {
    process.env.REDIS_URL = 'redis://:p@redis:6379';
    delete process.env.REDIS_CACHE_URL;
    const durable = getRedis();
    expect(durable).not.toBeNull();
    expect(getCacheRedis()).toBe(durable);
    expect(constructed).toHaveLength(1);
});

it('returns null when neither is configured, which every caller treats as no cache', () => {
    delete process.env.REDIS_URL;
    delete process.env.REDIS_CACHE_URL;
    expect(getCacheRedis()).toBeNull();
});

it('builds a SEPARATE fail-fast client when REDIS_CACHE_URL is set', () => {
    process.env.REDIS_URL = 'redis://:p@redis:6379';
    process.env.REDIS_CACHE_URL = 'redis://:p@redis-cache:6379';
    const durable = getRedis();
    const cache = getCacheRedis();
    expect(cache).not.toBe(durable);
    expect(getCacheRedis()).toBe(cache); // a singleton, not a client per call

    const built = constructed.find((c) => c.url === 'redis://:p@redis-cache:6379');
    expect(built).toBeDefined();
    expect(built!.opts).toMatchObject({
        enableOfflineQueue: false,
        maxRetriesPerRequest: 1,
        commandTimeout: 1000,
        connectionName: 'agrent-cache',
    });
    // Control: the durable client keeps BullMQ's settings, so the assertion
    // above is about the cache client and not about every client.
    const durableBuilt = constructed.find((c) => c.url === 'redis://:p@redis:6379');
    expect(durableBuilt!.opts).toMatchObject({ maxRetriesPerRequest: null });
    expect(durableBuilt!.opts.enableOfflineQueue).toBeUndefined();
});
