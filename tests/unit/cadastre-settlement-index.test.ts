/**
 * The shared "get these settlements indexed" resolver (#3325) — the BOUNDS.
 *
 * This module exists because the lookup by identifier and the viewport overlay
 * ask the same question of a set of ЕКАТТЕ codes, and the bounds are the part
 * that must not be duplicated: three new settlement fetches per request, three
 * in flight across the deployment, one job per ЕКАТТЕ, a ten-minute negative
 * cache. A second spelling of that loop is a second set of bounds on a public
 * portal, and the one that gets relaxed is whichever its author was reading.
 *
 * Its two callers have their own suites, and both exercise it — but a bound
 * asserted only through a caller is a bound nobody re-checks when the OTHER
 * caller changes. So it is tested here directly, and the de-duplication and
 * in-flight cap run the REAL Lua claim script on `ioredis-mock` (which
 * executes Lua): a mocked claim would assert that this module calls it, not
 * that two requests cannot both start the same settlement.
 *
 * Every ЕКАТТЕ here exists only in this test.
 */
interface FakeMarker {
    ekatte: string;
    absent: boolean;
    archiveFetchedAt: Date | null;
    indexedAt: Date;
}
const db = { markers: [] as FakeMarker[] };
const settlementFindMany = jest.fn(async (args: { where: { ekatte: { in: string[] } }; take: number }) =>
    db.markers.filter((m) => args.where.ekatte.in.includes(m.ekatte)).slice(0, args.take),
);
jest.mock('@/lib/prisma', () => ({
    prisma: { cadastreLookupSettlement: { findMany: (a: never) => settlementFindMany(a) } },
}));

const enqueueMock = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: (...args: unknown[]) => enqueueMock(...args),
}));

let redisInstance: unknown = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => redisInstance,
}));

import RedisMock from 'ioredis-mock';
import { resolveSettlementIndexes } from '@/app-layer/usecases/cadastre-settlement-index';
import {
    CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT,
    CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST,
    cadastreLookupIndexJobKey,
} from '@/lib/cadastre/lookup-index';
import { cadastreLookupFailureKey } from '@/lib/cadastre/lookup-state';
import { makeRequestContext } from '../helpers/make-context';

type Redis = import('ioredis').default;
const sharedRedis = new RedisMock();
const redis = () => redisInstance as Redis;

const CTX = makeRequestContext('EDITOR');
const NOW = Date.parse('2026-12-07T09:00:00Z');
const DAY = 86_400_000;

/** Codes that exist only here. `s(0)` … `s(n)`, all five digits. */
const s = (n: number) => String(90200 + n);

function fresh(ekatte: string, absent = false) {
    db.markers.push({
        ekatte,
        absent,
        archiveFetchedAt: absent ? null : new Date(NOW - DAY),
        indexedAt: new Date(NOW - 3_600_000),
    });
}

beforeEach(async () => {
    jest.clearAllMocks();
    db.markers = [];
    redisInstance = sharedRedis;
    await redis().flushall();
    enqueueMock.mockResolvedValue({ id: 'job-1' });
});

it('puts every requested settlement in exactly ONE bucket', async () => {
    // The property both callers depend on: no ЕКАТТЕ may be in two buckets or
    // in none, or an id (or a viewport) falls through unanswered.
    fresh(s(1));
    fresh(s(2), true);
    await redis().set(cadastreLookupFailureKey(s(3)), 'opendata-http');
    const asked = [s(1), s(2), s(3), s(4)];
    const state = await resolveSettlementIndexes(CTX, asked, NOW);

    const buckets = new Map<string, string[]>();
    for (const e of asked) {
        const found = [
            state.fresh.has(e) ? 'fresh' : null,
            state.absent.has(e) ? 'absent' : null,
            state.pending.has(e) ? 'pending' : null,
            state.unavailable.has(e) ? 'unavailable' : null,
        ].filter(Boolean) as string[];
        buckets.set(e, found);
    }
    expect([...buckets.values()].map((b) => b.length)).toEqual([1, 1, 1, 1]);
    expect(buckets.get(s(1))).toEqual(['fresh']);
    expect(buckets.get(s(2))).toEqual(['absent']);
    expect(buckets.get(s(3))).toEqual(['unavailable']);
    expect(buckets.get(s(4))).toEqual(['pending']);
});

it('reads nothing and queues nothing for an empty ask', async () => {
    const state = await resolveSettlementIndexes(CTX, [], NOW);
    expect(state.fresh.size + state.absent.size + state.pending.size + state.unavailable.size).toBe(0);
    expect(settlementFindMany).not.toHaveBeenCalled();
    expect(enqueueMock).not.toHaveBeenCalled();
});

it('starts at most the per-request number of new fetches, and defers the rest as pending', async () => {
    const asked = Array.from({ length: CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST + 3 }, (_, i) => s(10 + i));
    const state = await resolveSettlementIndexes(CTX, asked, NOW);
    expect(enqueueMock).toHaveBeenCalledTimes(CADASTRE_LOOKUP_MAX_NEW_FETCHES_PER_REQUEST);
    // The ones NOT started are pending, not unavailable: nothing is known
    // about them yet and the caller's next request picks them up.
    expect(state.pending.size).toBe(asked.length);
    expect(state.unavailable.size).toBe(0);
});

it('cannot exceed the deployment-wide slots, across SEPARATE requests', async () => {
    // The per-request bound alone does not bound the total — this is the half
    // that stops one caller cycling codes from holding the portal open.
    let started = 0;
    for (let i = 0; i < 4; i++) {
        enqueueMock.mockClear();
        await resolveSettlementIndexes(CTX, [s(20 + i)], NOW);
        started += enqueueMock.mock.calls.length;
    }
    expect(started).toBe(CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT);
});

it('queues ONE job per settlement, deduplicated by ЕКАТТЕ', async () => {
    await resolveSettlementIndexes(CTX, [s(30), s(30)], NOW);
    expect(enqueueMock).toHaveBeenCalledTimes(1);
    expect(enqueueMock).toHaveBeenCalledWith(
        'cadastre-lookup-index',
        { ekatte: s(30) },
        { deduplication: { id: cadastreLookupIndexJobKey(s(30)) } },
    );
});

it('is unavailable — never pending — when the queue refuses the job', async () => {
    enqueueMock.mockRejectedValue(new Error('bullmq is down'));
    const state = await resolveSettlementIndexes(CTX, [s(40)], NOW);
    // Nothing will run, so pending would promise a retry that cannot succeed.
    expect(state.unavailable.get(s(40))).toBe('enqueue-failed');
    expect(state.pending.size).toBe(0);
    // And the claim is given back, or the settlement stays unfetchable until
    // the claim goes stale.
    const second = await resolveSettlementIndexes(CTX, [s(40)], NOW);
    expect(second.unavailable.get(s(40))).toBe('enqueue-failed');
});

it('keeps the claim — and stays pending — when the enqueue only times out', async () => {
    // The add is not cancelled and may still land, so releasing would let the
    // job run uncounted and calling it unavailable would be a wrong answer.
    enqueueMock.mockImplementation(() => new Promise(() => {}));
    jest.useFakeTimers();
    const promise = resolveSettlementIndexes(CTX, [s(50)], NOW);
    await jest.advanceTimersByTimeAsync(3_000);
    const state = await promise;
    jest.useRealTimers();
    expect(state.pending.has(s(50))).toBe(true);
    expect(state.unavailable.size).toBe(0);
});

it('is unavailable when the negative cache itself cannot be read', async () => {
    redisInstance = null;
    const state = await resolveSettlementIndexes(CTX, [s(60)], NOW);
    // Guessing "not failed" would start a fetch the deployment-wide bound
    // cannot see, because that bound lives in the same unreachable Redis.
    expect(state.unavailable.get(s(60))).toBe('state-unavailable');
    expect(enqueueMock).not.toHaveBeenCalled();
});

it('treats a stale index as work to redo, not as a fresh answer', async () => {
    db.markers.push({
        ekatte: s(70),
        absent: false,
        archiveFetchedAt: new Date(NOW - 30 * DAY), // past the 14-day archive window
        indexedAt: new Date(NOW - 30 * DAY),
    });
    const state = await resolveSettlementIndexes(CTX, [s(70)], NOW);
    expect(state.fresh.has(s(70))).toBe(false);
    expect(state.pending.has(s(70))).toBe(true);
});
