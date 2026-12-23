/**
 * AI calls of one farm that start together count each other.
 *
 * The budget sums a ledger written AFTER the model answers, so without a
 * reservation every call started in the same moment reads the same total and
 * passes. Runs against an in-memory Redis; the ledger is a variable that
 * `run` adds to, as `recordAiUsage` does.
 */
import RedisMock from 'ioredis-mock';

import { makeRequestContext } from '../helpers/make-context';

const LIMIT = 1_000;
let mockUsed = 0;
let mockLimit: number | null = LIMIT;
const mockAssert = jest.fn(async () => {
    if (mockLimit !== null && mockUsed >= mockLimit) throw new Error('AI_BUDGET_EXCEEDED');
    return { used: mockUsed, limit: mockLimit, remaining: null, softWarn: false, mode: 'SELFHOSTED' };
});
jest.mock('@/app-layer/ai/budget', () => ({ assertAiBudget: () => mockAssert() }));

let mockRedis: unknown = null;
jest.mock('@/lib/redis', () => ({ getRedis: () => mockRedis }));

import {
    RESERVATION_TTL_MS,
    reservationKey,
    withAiBudget,
} from '@/app-layer/ai/budget-reservation';

const ctx = makeRequestContext('ADMIN');
const redis = new RedisMock();

/** `n` calls started together, each costing `cost`; all are open at once. */
async function burst(n: number, cost: number) {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let ran = 0;
    const calls = Array.from({ length: n }, () =>
        withAiBudget(ctx, cost, async () => {
            ran += 1;
            await gate;
            mockUsed += cost;
        }),
    );
    const settled = Promise.allSettled(calls);
    await new Promise((r) => setTimeout(r, 50));
    open();
    const results = await settled;
    return {
        ran,
        refusals: results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : [])),
    };
}

beforeEach(async () => {
    await redis.flushall();
    mockRedis = redis;
    mockUsed = 0;
    mockLimit = LIMIT;
});

describe('withAiBudget', () => {
    it('admits only the calls the remaining budget covers', async () => {
        mockUsed = 700;
        const { ran, refusals } = await burst(10, 100);
        expect(ran).toBe(3);
        expect(mockUsed).toBe(LIMIT);
        expect(refusals).toHaveLength(7);
        for (const r of refusals) expect(r).toMatchObject({ code: 'AI_BUDGET_IN_USE', status: 409 });
    });

    it('lets every call through when the budget covers them all', async () => {
        const { ran } = await burst(9, 100);
        expect(ran).toBe(9);
    });

    it('a single call near the limit is judged by the ledger alone, however large', async () => {
        mockUsed = 999;
        await expect(withAiBudget(ctx, 50_000, async () => 'answered')).resolves.toBe('answered');
    });

    it('releases after success, after a failed call and after a refusal', async () => {
        await withAiBudget(ctx, 100, async () => undefined);
        await expect(
            withAiBudget(ctx, 100, async () => {
                throw new Error('provider down');
            }),
        ).rejects.toThrow('provider down');
        mockUsed = LIMIT;
        await expect(withAiBudget(ctx, 100, async () => undefined)).rejects.toThrow(
            'AI_BUDGET_EXCEEDED',
        );
        expect(await redis.zcard(reservationKey(ctx.tenantId))).toBe(0);
    });

    it('forgets a reservation nobody released once it has expired', async () => {
        const key = reservationKey(ctx.tenantId);
        mockUsed = 500;
        await redis.zadd(key, Date.now() + RESERVATION_TTL_MS, 'crashed:900');
        // Control: while it is live it counts.
        await expect(withAiBudget(ctx, 10, async () => 'ok')).rejects.toMatchObject({
            code: 'AI_BUDGET_IN_USE',
        });
        await redis.zadd(key, Date.now() - 1, 'crashed:900');
        await expect(withAiBudget(ctx, 10, async () => 'ok')).resolves.toBe('ok');
    });

    it("does not count another farm's calls", async () => {
        mockUsed = 500;
        await redis.zadd(reservationKey('other-farm'), Date.now() + 60_000, 'x:900');
        await expect(withAiBudget(ctx, 10, async () => 'ok')).resolves.toBe('ok');
    });

    it('never refuses an unlimited farm for its own running calls', async () => {
        mockLimit = null;
        expect((await burst(20, 1_000_000)).ran).toBe(20);
    });

    it('falls back to the ledger check when Redis is absent, failing or silent', async () => {
        mockUsed = 700;
        mockRedis = null;
        expect((await burst(5, 100)).ran).toBe(5);

        mockUsed = 700;
        mockRedis = {
            multi: () => {
                throw new Error('connection refused');
            },
            zrem: async () => {
                throw new Error('connection refused');
            },
        };
        await expect(withAiBudget(ctx, 1, async () => 'ok')).resolves.toBe('ok');

        const never = new Promise<never>(() => undefined);
        const chain: Record<string, unknown> = { exec: () => never };
        for (const c of ['zremrangebyscore', 'zrange', 'zadd', 'pexpire']) chain[c] = () => chain;
        mockRedis = { multi: () => chain, zrem: () => never };
        await expect(withAiBudget(ctx, 1, async () => 'ok')).resolves.toBe('ok');
    });
});
