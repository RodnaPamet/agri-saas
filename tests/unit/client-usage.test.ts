/**
 * The read side of the usage counter (#3865), over what the counter WROTE.
 *
 * `recordUsage` fills an in-memory Redis and `getClientUsage` reads it back, so
 * a change to the field encoding on one side only fails here.
 */
import RedisMock from 'ioredis-mock';

import { getClientUsage, TOP_ROUTES } from '@/app-layer/usecases/client-usage';
import { recordUsage, usageBucketKey, usageField } from '@/lib/observability/usage-counter';
import { getRedis } from '@/lib/redis';

jest.mock('@/lib/redis', () => ({ getRedis: jest.fn() }));

const DAY = 24 * 3600 * 1000;
const NOW = new Date('2026-12-28T12:00:00Z');
const ago = (days: number) => usageBucketKey(new Date(NOW.getTime() - days * DAY));

describe('getClientUsage', () => {
    let redis: InstanceType<typeof RedisMock>;

    beforeEach(async () => {
        redis = new RedisMock();
        await redis.flushall();
        (getRedis as jest.Mock).mockReset().mockReturnValue(redis);
    });

    it('reads back what the counter writes', async () => {
        recordUsage({ client: 'ios/1.0', device: 'unknown', method: 'get', route: 'journal' });
        await new Promise((r) => setTimeout(r, 20)); // the counter is fire-and-forget

        const usage = await getClientUsage();
        expect(usage).toMatchObject({
            available: true,
            days: 30,
            totalRequests: 1,
            byClient: [{ client: 'ios/1.0', device: 'unknown', requests: 1 }],
            topRoutes: [{ method: 'GET', route: 'journal', requests: 1 }],
        });
    });

    it('adds up the days, by version and device and by route, busiest first', async () => {
        await redis.hset(ago(0), usageField('ios/1.0', 'unknown', 'GET', 'journal'), 5);
        await redis.hset(ago(3), usageField('ios/1.0', 'unknown', 'POST', 'journal'), 2);
        await redis.hset(ago(29), usageField('unknown', 'desktop', 'GET', 'journal'), 10);
        await redis.hset(ago(29), usageField('unknown', 'mobile', 'GET', 'exchange'), 1);

        const usage = await getClientUsage(NOW);
        expect(usage.totalRequests).toBe(18);
        expect(usage.byClient).toEqual([
            { client: 'unknown', device: 'desktop', requests: 10 },
            { client: 'ios/1.0', device: 'unknown', requests: 7 },
            { client: 'unknown', device: 'mobile', requests: 1 },
        ]);
        expect(usage.topRoutes).toEqual([
            { method: 'GET', route: 'journal', requests: 15 },
            { method: 'POST', route: 'journal', requests: 2 },
            { method: 'GET', route: 'exchange', requests: 1 },
        ]);
    });

    it('leaves out a day before the window and a field it did not write', async () => {
        await redis.hset(ago(30), usageField('ios/1.0', 'unknown', 'GET', 'journal'), 100);
        await redis.hset(ago(1), 'something-else', 100);
        await redis.hset(ago(1), usageField('ios/1.0', 'unknown', 'GET', 'journal'), 1);

        expect((await getClientUsage(NOW)).totalRequests).toBe(1);
    });

    it('shows the busiest routes only, and still counts every request', async () => {
        for (let i = 0; i < TOP_ROUTES + 5; i++) {
            await redis.hset(ago(0), usageField('unknown', 'desktop', 'GET', `route-${i}`), i + 1);
        }
        const usage = await getClientUsage(NOW);
        expect(usage.topRoutes).toHaveLength(TOP_ROUTES);
        expect(usage.topRoutes[0]).toEqual({ method: 'GET', route: `route-${TOP_ROUTES + 4}`, requests: TOP_ROUTES + 5 });
        expect(usage.totalRequests).toBe(((TOP_ROUTES + 5) * (TOP_ROUTES + 6)) / 2);
    });

    it.each([
        ['there is no Redis', () => null],
        ['Redis refuses', () => ({ hgetall: () => Promise.reject(new Error('down')) })],
    ])('says it could not look when %s, rather than "no requests"', async (_, client) => {
        (getRedis as jest.Mock).mockReturnValue(client());
        expect(await getClientUsage(NOW)).toMatchObject({ available: false, totalRequests: 0 });
    });
});
