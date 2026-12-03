/**
 * The cadastre lookup's in-flight claim (#3307) on a REAL Redis.
 *
 * The bound on settlement fetches — one claim per ЕКАТТЕ, at most
 * `CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT` at once, stale claims dropped — is a
 * Lua script. The usecase tests run it on `ioredis-mock`, which executes Lua
 * in an emulator; this runs it where production does, for the reason
 * `redis-rate-limit.test.ts` gives: mocking the script would only assert that
 * it is called.
 *
 * Gating mirrors that suite and `bullmq-real-api.test.ts`: `REDIS_URL_TEST`
 * (what CI sets) first, a short probe so a missing local Redis cannot hang the
 * run, and escalation to a FAILURE when CI's test job — which declares a Redis
 * service and sets both of those suites' REQUIRE flags — cannot reach it.
 * `@/lib/redis` is pointed at this file's own client rather than `REDIS_URL`
 * being set, because `REDIS_URL` must never be set for the jest job.
 */
import IORedis from 'ioredis';

const REDIS_URL = process.env.REDIS_URL_TEST || process.env.REDIS_URL || 'redis://127.0.0.1:6379';
const REQUIRE_REDIS =
    process.env.BULLMQ_SMOKE_REQUIRE_REDIS === '1' || process.env.REDIS_RATE_LIMIT_REQUIRE_REDIS === '1';

let client: IORedis | null = null;
jest.mock('@/lib/redis', () => ({
    getRedis: () => client,
}));

import {
    CADASTRE_LOOKUP_IN_FLIGHT_KEY,
    cadastreLookupFailureKey,
    claimSettlementFetch,
    refreshSettlementFetch,
    releaseSettlementFetch,
} from '@/lib/cadastre/lookup-state';
import {
    CADASTRE_LOOKUP_CLAIM_STALE_MS,
    CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT,
} from '@/lib/cadastre/lookup-index';

async function probeRedis(): Promise<boolean> {
    const probe = new IORedis(REDIS_URL, {
        maxRetriesPerRequest: 1,
        connectTimeout: 2000,
        lazyConnect: true,
        retryStrategy: () => null,
    });
    try {
        await probe.connect();
        await probe.ping();
        return true;
    } catch {
        return false;
    } finally {
        probe.disconnect();
    }
}

let available = false;

beforeAll(async () => {
    available = await probeRedis();
    if (!available) return;
    client = new IORedis(REDIS_URL, { maxRetriesPerRequest: 1 });
});

const FAILED = ['90051', '90061'].map(cadastreLookupFailureKey);

beforeEach(async () => {
    if (available) await client!.del(CADASTRE_LOOKUP_IN_FLIGHT_KEY, ...FAILED);
});

afterAll(async () => {
    if (client) {
        await client.del(CADASTRE_LOOKUP_IN_FLIGHT_KEY, ...FAILED).catch(() => undefined);
        // QUIT, not disconnect — a leaked handle has killed a jest worker here before.
        await client.quit().catch(() => client?.disconnect());
    }
});

describe('cadastre lookup claim — real Redis', () => {
    it('reports whether it ran', () => {
        if (!available) {
            console.warn(`[cadastre-lookup-claim] NOT RUN — no Redis at ${REDIS_URL}; the Lua is unproven here.`);
            if (REQUIRE_REDIS) {
                throw new Error(`a REQUIRE flag is set but Redis at ${REDIS_URL} is unreachable`);
            }
        }
        expect(typeof available).toBe('boolean');
    });

    it('claims a settlement once, and caps how many are in flight', async () => {
        if (!available) return;
        const now = Date.now();
        expect(CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT).toBe(3);
        const results = await Promise.all(
            ['90031', '90031', '90032', '90033', '90034'].map((e) => claimSettlementFetch(e, now)),
        );
        expect(results.filter((r) => r === 'claimed')).toHaveLength(3);
        expect(results.filter((r) => r === 'in-flight')).toHaveLength(1);
        expect(results.filter((r) => r === 'at-capacity')).toHaveLength(1);
        expect((await client!.zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1)).sort()).toEqual(['90031', '90032', '90033']);
        // The set expires on its own once nothing is claimed for the stale window.
        const ttl = await client!.pttl(CADASTRE_LOOKUP_IN_FLIGHT_KEY);
        expect(ttl).toBeGreaterThan(0);
        expect(ttl).toBeLessThanOrEqual(CADASTRE_LOOKUP_CLAIM_STALE_MS);
    });

    it('a release frees a slot; a stale claim stops counting', async () => {
        if (!available) return;
        const now = Date.now();
        for (const e of ['90041', '90042', '90043']) expect(await claimSettlementFetch(e, now)).toBe('claimed');
        expect(await claimSettlementFetch('90044', now)).toBe('at-capacity');

        await releaseSettlementFetch('90041');
        expect(await claimSettlementFetch('90044', now)).toBe('claimed');

        // Past the stale window every old claim is dropped before counting.
        const later = now + CADASTRE_LOOKUP_CLAIM_STALE_MS + 1;
        expect(await claimSettlementFetch('90045', later)).toBe('claimed');
        expect(await client!.zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1)).toEqual(['90045']);
    });

    it('refuses a settlement inside its negative-cache window, atomically with the claim', async () => {
        if (!available) return;
        const now = Date.now();
        await client!.set(cadastreLookupFailureKey('90051'), 'opendata-http', 'EX', 60);
        expect(await claimSettlementFetch('90051', now)).toBe('recently-failed');
        expect(await client!.zrange(CADASTRE_LOOKUP_IN_FLIGHT_KEY, 0, -1)).toEqual([]);
        // Control: the window expiring lets it be claimed.
        await client!.del(cadastreLookupFailureKey('90051'));
        expect(await claimSettlementFetch('90051', now)).toBe('claimed');
    });

    it('the running job\'s heartbeat keeps its claim from going stale', async () => {
        if (!available) return;
        const now = Date.now();
        expect(await claimSettlementFetch('90061', now)).toBe('claimed');
        const later = now + CADASTRE_LOOKUP_CLAIM_STALE_MS + 1;
        await refreshSettlementFetch('90061', later - 1000);
        // Past the original claim's stale cutoff it still counts as in flight.
        expect(await claimSettlementFetch('90061', later)).toBe('in-flight');
        expect(await client!.pttl(CADASTRE_LOOKUP_IN_FLIGHT_KEY)).toBeGreaterThan(0);
    });
});
