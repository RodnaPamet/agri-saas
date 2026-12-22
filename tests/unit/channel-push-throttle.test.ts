/**
 * One push per person per channel per 30 s (owner ruling 2026-12-21) — the
 * claim, the held-event set and the release, EXECUTED against a Redis that
 * honours `SET … EX … NX`, `PTTL` and `MULTI`.
 *
 * `ioredis-mock` implements all of them, so the window, its TTL and the held
 * set are real here rather than asserted on the call. The fail-open half is
 * driven with clients that throw, hang, or are absent, because "send" is the
 * answer the ruling requires in each and the opposite answer loses a message.
 */
import RedisMock from 'ioredis-mock';

jest.mock('@/lib/redis', () => ({ getRedis: () => null }));

import {
    CHANNEL_PUSH_THROTTLE_SECONDS,
    HELD_SET_TTL_MS,
    CLAIM_TIMEOUT_MS,
    channelPushHeldKey,
    channelPushThrottleKey,
    claimChannelPushSlot,
    clearHeldChannelPushes,
    noteHeldChannelPush,
    readHeldChannelPushes,
    releaseChannelPushSlot,
    trailingWindowIdFor,
    isTrailingAttemptOf,
    markChannelPushSent,
    wasChannelPushSent,
    channelPushSentKey,
    noteHeldChannelPushes,
    WORKER_TIMEOUT_MS,
} from '@/lib/channels/push-throttle';

describe('claimChannelPushSlot', () => {
    let redis: InstanceType<typeof RedisMock>;
    beforeEach(async () => {
        redis = new RedisMock();
        await redis.flushall();
    });

    it('the first push in the window is sent and opens a 30 s window', async () => {
        const c = await claimChannelPushSlot('u-1', 'ch-1', redis);
        expect(c.send).toBe(true);
        expect(c.windowId).toEqual(expect.any(String));
        const key = channelPushThrottleKey('u-1', 'ch-1');
        expect(await redis.get(key)).toBe(c.windowId);
        const ttl = await redis.ttl(key);
        expect(CHANNEL_PUSH_THROTTLE_SECONDS).toBe(30);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(30);
    });

    it('a later push in the window is HELD against the open window, with its end', async () => {
        const first = await claimChannelPushSlot('u-1', 'ch-1', redis);
        const second = await claimChannelPushSlot('u-1', 'ch-1', redis);
        const third = await claimChannelPushSlot('u-1', 'ch-1', redis);
        expect(second).toEqual({ send: false, windowId: first.windowId, endsInMs: expect.any(Number) });
        expect(third.send).toBe(false);
        if (second.send) throw new Error('unreachable');
        expect(second.endsInMs).toBeGreaterThan(0);
        expect(second.endsInMs).toBeLessThanOrEqual(30_000);
    });

    it('another channel, or another person, has its own window', async () => {
        expect((await claimChannelPushSlot('u-1', 'ch-1', redis)).send).toBe(true);
        expect((await claimChannelPushSlot('u-1', 'ch-2', redis)).send).toBe(true);
        expect((await claimChannelPushSlot('u-2', 'ch-1', redis)).send).toBe(true);
    });

    it('once the window has passed, the next push opens a NEW window', async () => {
        const first = await claimChannelPushSlot('u-1', 'ch-1', redis);
        // The expiry is Redis's job; removing the key is what expiry does.
        await redis.del(channelPushThrottleKey('u-1', 'ch-1'));
        const next = await claimChannelPushSlot('u-1', 'ch-1', redis);
        expect(next.send).toBe(true);
        expect(next.windowId).not.toBe(first.windowId);
    });

    it('a window that closed between the claim and the read-back is claimed again', async () => {
        // SET NX loses once, then the read-back finds nothing: the window
        // closed in between. Holding against it would hold against a window
        // nobody drains.
        const real = redis;
        let lost = false;
        const racy = {
            set: (...a: Parameters<typeof real.set>) => {
                if (!lost) {
                    lost = true;
                    return Promise.resolve(null);
                }
                return real.set(...a);
            },
            get: real.get.bind(real),
            del: real.del.bind(real),
            multi: real.multi.bind(real),
        };
        const c = await claimChannelPushSlot('u-1', 'ch-1', racy as never);
        expect(c.send).toBe(true);
        expect(c.windowId).toEqual(expect.any(String));
    });

    describe('fails OPEN', () => {
        it('with no Redis configured', async () => {
            expect(await claimChannelPushSlot('u-1', 'ch-1', null)).toEqual({ send: true, windowId: null });
            // The default client is `getRedis()`, mocked to null here.
            expect((await claimChannelPushSlot('u-1', 'ch-1')).send).toBe(true);
        });

        it('when Redis errors', async () => {
            const broken = { set: jest.fn().mockRejectedValue(new Error('ECONNRESET')) };
            expect(await claimChannelPushSlot('u-1', 'ch-1', broken as never)).toEqual({ send: true, windowId: null });
            expect(broken.set).toHaveBeenCalled();
        });

        it('when Redis does not answer in time, without waiting for it', async () => {
            jest.useFakeTimers();
            try {
                const hung = { set: jest.fn(() => new Promise(() => undefined)) };
                const p = claimChannelPushSlot('u-1', 'ch-1', hung as never);
                await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
                expect((await p).send).toBe(true);
            } finally {
                jest.useRealTimers();
            }
        });

        it('a late rejection after the timeout is not an unhandled rejection', async () => {
            jest.useFakeTimers();
            try {
                let reject!: (e: Error) => void;
                const late = { set: jest.fn(() => new Promise((_r, rj) => { reject = rj; })) };
                const p = claimChannelPushSlot('u-1', 'ch-1', late as never);
                await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
                expect((await p).send).toBe(true);
                reject(new Error('too late'));
                await Promise.resolve();
            } finally {
                jest.useRealTimers();
            }
        });
    });
});

describe('the held set', () => {
    let redis: InstanceType<typeof RedisMock>;
    beforeEach(async () => {
        redis = new RedisMock();
        await redis.flushall();
    });

    const held = (postId: string, reason: 'mention' | 'reply' = 'mention') => ({ postId, reason });

    it('notes held posts per window WITH their reason, and reading does not clear them', async () => {
        expect(await noteHeldChannelPush('u-1', 'ch-1', 'w1', held('p-1'), redis)).toBe(true);
        expect(await noteHeldChannelPush('u-1', 'ch-1', 'w1', held('p-2', 'reply'), redis)).toBe(true);
        expect(await noteHeldChannelPush('u-1', 'ch-1', 'w2', held('p-3'), redis)).toBe(true);
        expect(await redis.pttl(channelPushHeldKey('u-1', 'ch-1', 'w1'))).toBeGreaterThan(0);

        const byId = (a: { postId: string }, b: { postId: string }) => a.postId.localeCompare(b.postId);
        const first = (await readHeldChannelPushes('u-1', 'ch-1', 'w1', redis)).sort(byId);
        expect(first).toEqual([held('p-1'), held('p-2', 'reply')]);
        // READ, not taken: a run that fails after this still finds them.
        expect((await readHeldChannelPushes('u-1', 'ch-1', 'w1', redis)).sort(byId)).toEqual(first);

        // A post noted AFTER the read survives the clear: it was never acted on.
        expect(await noteHeldChannelPush('u-1', 'ch-1', 'w1', held('p-late'), redis)).toBe(true);
        await clearHeldChannelPushes('u-1', 'ch-1', 'w1', first, redis);
        expect(await readHeldChannelPushes('u-1', 'ch-1', 'w1', redis)).toEqual([held('p-late')]);
        // Another window is untouched.
        expect(await readHeldChannelPushes('u-1', 'ch-1', 'w2', redis)).toEqual([held('p-3')]);
    });

    it('a held set outlives a long outage: 24 hours, not minutes', async () => {
        // An expired set reads as "nothing held" and the trailing job then
        // succeeds having told nobody — so the TTL must outlast an outage.
        expect(HELD_SET_TTL_MS).toBe(24 * 60 * 60 * 1000);
        await noteHeldChannelPush('u-1', 'ch-1', 'w1', held('p-1'), redis);
        expect(await redis.pttl(channelPushHeldKey('u-1', 'ch-1', 'w1'))).toBeGreaterThan(60 * 60 * 1000);
    });

    it('a claim can be opened under a caller-chosen id, which a later loser reads back', async () => {
        const own = trailingWindowIdFor('w1');
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis, { windowId: own })).toEqual({ send: true, windowId: own });
        const lost = await claimChannelPushSlot('u-1', 'ch-1', redis, { windowId: own });
        expect(lost.send).toBe(false);
        expect(lost.windowId).toBe(own);
    });

    it('each attempt gets its own id, recognisable as the drained window\'s and no other\'s', () => {
        const a = trailingWindowIdFor('w1');
        const b = trailingWindowIdFor('w1');
        expect(a).not.toBe(b);
        expect(isTrailingAttemptOf(a, 'w1')).toBe(true);
        expect(isTrailingAttemptOf('w1', 'w1')).toBe(false);
        expect(isTrailingAttemptOf(trailingWindowIdFor('w2'), 'w1')).toBe(false);
        // An attempt OF an attempt belongs to that attempt's job, not to w1's.
        expect(isTrailingAttemptOf(trailingWindowIdFor(a), 'w1')).toBe(false);
    });

    it('the sent marker is written, read back, and an unreadable one THROWS', async () => {
        expect(await wasChannelPushSent('u-1', 'ch-1', 'w1', redis)).toBe(false);
        expect(await markChannelPushSent('u-1', 'ch-1', 'w1', redis)).toBe(true);
        expect(await wasChannelPushSent('u-1', 'ch-1', 'w1', redis)).toBe(true);
        expect(await wasChannelPushSent('u-1', 'ch-1', 'w2', redis)).toBe(false);
        expect(await redis.pttl(channelPushSentKey('u-1', 'ch-1', 'w1'))).toBeGreaterThan(60 * 60 * 1000);
        const broken = { exists: jest.fn().mockRejectedValue(new Error('ECONNRESET')) };
        await expect(wasChannelPushSent('u-1', 'ch-1', 'w1', broken as never)).rejects.toThrow('ECONNRESET');
        await expect(wasChannelPushSent('u-1', 'ch-1', 'w1', null)).rejects.toThrow();
    });

    it('a carry notes every post in ONE command', async () => {
        const multi = redis.multi.bind(redis);
        const spy = jest.spyOn(redis, 'multi').mockImplementation(() => multi());
        expect(await noteHeldChannelPushes('u-1', 'ch-1', 'w9', [held('p-1'), held('p-2', 'reply')], redis)).toBe(true);
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
        expect(await readHeldChannelPushes('u-1', 'ch-1', 'w9', redis)).toHaveLength(2);
    });

    it('worker-side calls wait longer than the request path', () => {
        expect(WORKER_TIMEOUT_MS).toBeGreaterThan(CLAIM_TIMEOUT_MS * 4);
    });

    it('a note that cannot be written answers false, so the caller SENDS', async () => {
        expect(await noteHeldChannelPush('u-1', 'ch-1', 'w1', held('p-1'), null)).toBe(false);
        const broken = { multi: () => { throw new Error('ECONNRESET'); } };
        expect(await noteHeldChannelPush('u-1', 'ch-1', 'w1', held('p-1'), broken as never)).toBe(false);
    });

    it('an unreadable set THROWS — never an empty list, which would read as "nothing held"', async () => {
        await expect(readHeldChannelPushes('u-1', 'ch-1', 'w1', null)).rejects.toThrow();
        const broken = { smembers: jest.fn().mockRejectedValue(new Error('ECONNRESET')) };
        await expect(readHeldChannelPushes('u-1', 'ch-1', 'w1', broken as never)).rejects.toThrow('ECONNRESET');
    });
});

describe('releaseChannelPushSlot', () => {
    let redis: InstanceType<typeof RedisMock>;
    beforeEach(async () => {
        redis = new RedisMock();
        await redis.flushall();
    });

    it('gives back the window this caller opened, so the next push is not hidden', async () => {
        const c = await claimChannelPushSlot('u-1', 'ch-1', redis);
        await releaseChannelPushSlot('u-1', 'ch-1', c.windowId!, redis);
        expect((await claimChannelPushSlot('u-1', 'ch-1', redis)).send).toBe(true);
    });

    it('never deletes somebody else\'s window', async () => {
        await claimChannelPushSlot('u-1', 'ch-1', redis);
        await releaseChannelPushSlot('u-1', 'ch-1', 'not-this-window', redis);
        expect((await claimChannelPushSlot('u-1', 'ch-1', redis)).send).toBe(false);
    });
});
