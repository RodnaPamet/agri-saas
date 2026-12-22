/**
 * One push per person per channel per 30 s (owner ruling 2026-12-21) — the
 * claim itself, EXECUTED against a Redis that honours `SET … EX … NX`.
 *
 * `ioredis-mock` implements NX and EX, so the window and the key's TTL are
 * real here rather than asserted on the call. The fail-open half is driven
 * with clients that throw, hang, or are absent, because "send" is the answer
 * the ruling requires in each and the opposite answer loses a message.
 */
import RedisMock from 'ioredis-mock';

jest.mock('@/lib/redis', () => ({ getRedis: () => null }));

import {
    CHANNEL_PUSH_THROTTLE_SECONDS,
    CLAIM_TIMEOUT_MS,
    channelPushThrottleKey,
    claimChannelPushSlot,
} from '@/lib/channels/push-throttle';

describe('claimChannelPushSlot', () => {
    let redis: InstanceType<typeof RedisMock>;
    beforeEach(async () => {
        redis = new RedisMock();
        await redis.flushall();
    });

    it('the first push in the window is sent and takes a 30 s key', async () => {
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis)).toBe(true);
        const ttl = await redis.ttl(channelPushThrottleKey('u-1', 'ch-1'));
        expect(CHANNEL_PUSH_THROTTLE_SECONDS).toBe(30);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(30);
    });

    it('a second push to the same person from the same channel is held back', async () => {
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis)).toBe(true);
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis)).toBe(false);
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis)).toBe(false);
    });

    it('another channel, or another person, has its own window', async () => {
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis)).toBe(true);
        expect(await claimChannelPushSlot('u-1', 'ch-2', redis)).toBe(true);
        expect(await claimChannelPushSlot('u-2', 'ch-1', redis)).toBe(true);
    });

    it('once the window has passed, the next push is sent again', async () => {
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis)).toBe(true);
        // The expiry is Redis's job; removing the key is what expiry does.
        await redis.del(channelPushThrottleKey('u-1', 'ch-1'));
        expect(await claimChannelPushSlot('u-1', 'ch-1', redis)).toBe(true);
    });

    describe('fails OPEN', () => {
        it('with no Redis configured', async () => {
            expect(await claimChannelPushSlot('u-1', 'ch-1', null)).toBe(true);
            // The default client is `getRedis()`, mocked to null here.
            expect(await claimChannelPushSlot('u-1', 'ch-1')).toBe(true);
        });

        it('when Redis errors', async () => {
            const broken = { set: jest.fn().mockRejectedValue(new Error('ECONNRESET')) };
            expect(await claimChannelPushSlot('u-1', 'ch-1', broken as never)).toBe(true);
            expect(broken.set).toHaveBeenCalled();
        });

        it('when Redis does not answer in time, without waiting for it', async () => {
            jest.useFakeTimers();
            try {
                const hung = { set: jest.fn(() => new Promise(() => undefined)) };
                const p = claimChannelPushSlot('u-1', 'ch-1', hung as never);
                await jest.advanceTimersByTimeAsync(CLAIM_TIMEOUT_MS);
                expect(await p).toBe(true);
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
                expect(await p).toBe(true);
                reject(new Error('too late'));
                await Promise.resolve();
            } finally {
                jest.useRealTimers();
            }
        });
    });
});
