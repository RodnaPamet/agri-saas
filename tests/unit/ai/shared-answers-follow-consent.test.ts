/**
 * Two mechanisms from #3766 hold state ACROSS requests, and neither may carry
 * an answer from one person, or one consent state, to another.
 *
 *  - The field briefing's cache and its single-flight lock are per FARM and
 *    day and language (`field-briefing:v3:<tenantId>:<date>:<locale>`), so colleagues share one
 *    briefing. That is only safe because the route asks the CALLER's own two
 *    switches BEFORE it reads the cache or waits on the flight: a colleague
 *    with the second switch off must get 403, not the briefing somebody else's
 *    consent paid for.
 *  - The budget reservation is per farm too, and holds only `<id>:<tokens>`:
 *    it counts, and never stores or returns a result. Two people's calls
 *    started together each get their own answer.
 */
import { NextRequest } from 'next/server';
import RedisMock from 'ioredis-mock';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// ── the briefing: a farm-wide cache the route must not open for the wrong person

let caller = 'u-a';
const farmCache = new Map<string, unknown>();
const cacheReads: string[] = [];
const getFieldBriefing = jest.fn(async (ctx: { tenantId: string; userId: string }) => {
    // The real key's shape: per farm and day, no person in it.
    const key = `field-briefing:v3:${ctx.tenantId}:2026-12-22:bg`;
    cacheReads.push(ctx.userId);
    if (!farmCache.has(key)) farmCache.set(key, { briefing: `made for ${ctx.userId}` });
    return farmCache.get(key);
});
jest.mock('@/app-layer/usecases/satellite-briefing', () => ({
    getFieldBriefing: (ctx: { tenantId: string; userId: string }) => getFieldBriefing(ctx),
}));
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: jest.fn(async () => ({ userId: caller, tenantId: 't1', requestId: 'r' })),
}));
const rows: Record<string, Record<string, unknown> | null> = {};
jest.mock('@/lib/prisma', () => {
    const client = {
        user: { findUnique: jest.fn(async (q: { where: { id: string } }) => rows[q.where.id] ?? null) },
    };
    return { __esModule: true, default: client, prisma: client };
});

// ── the reservation: a farm-wide counter
let mockRedis: unknown = null;
jest.mock('@/lib/redis', () => ({ getRedis: () => mockRedis, getCacheRedis: () => null }));
jest.mock('@/app-layer/ai/budget', () => ({
    assertAiBudget: async () => ({ used: 0, limit: 1_000_000, remaining: null, softWarn: false, mode: 'SELFHOSTED' }),
}));

import { GET } from '@/app/api/t/[tenantSlug]/reports/field-briefing/route';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';
import { reservationKey, withAiBudget } from '@/app-layer/ai/budget-reservation';
import { makeRequestContext } from '../../helpers/make-context';

const AT = new Date('2026-12-22T08:00:00Z');
const BOTH = {
    aiConsentAt: AT,
    aiConsentVersion: AI_CONSENT_VERSION,
    aiExtraDataConsentAt: AT,
    aiExtraDataConsentVersion: AI_CONSENT_VERSION,
};

const call = async (who: string) => {
    caller = who;
    return GET(new NextRequest('http://localhost/api/t/acme/reports/field-briefing'), {
        params: Promise.resolve({ tenantSlug: 'acme' }),
    });
};

describe('the farm-wide briefing is served only to a caller whose own switches allow it', () => {
    beforeEach(() => {
        farmCache.clear();
        cacheReads.length = 0;
        getFieldBriefing.mockClear();
        rows['u-a'] = BOTH;
        rows['u-off'] = { ...BOTH, aiExtraDataConsentAt: null, aiExtraDataConsentVersion: null };
        rows['u-stale'] = { ...BOTH, aiExtraDataConsentVersion: '2026-12-21' };
        rows['u-none'] = null;
    });

    it('a colleague made it; the second switch off, an older text or no consent get 403 and never reach the cache', async () => {
        expect((await call('u-a')).status).toBe(200);
        expect(farmCache.size).toBe(1);
        for (const who of ['u-off', 'u-stale', 'u-none']) {
            const res = await call(who);
            expect({ who, status: res.status }).toEqual({ who, status: 403 });
        }
        // Only the consenting caller ever opened the farm's cache.
        expect(cacheReads).toEqual(['u-a']);
    });

    it('control: a second colleague with both switches gets the shared briefing', async () => {
        rows['u-b'] = BOTH;
        await call('u-a');
        const res = await call('u-b');
        expect(res.status).toBe(200);
        expect(cacheReads).toEqual(['u-a', 'u-b']);
    });

    it('the real cache and flight key name the farm and day, and the route asks consent first', () => {
        const usecase = readFileSync(
            path.join(__dirname, '../../../src/app-layer/usecases/satellite-briefing.ts'),
            'utf8',
        );
        expect(usecase).toMatch(/const cacheKey = `field-briefing:v3:\$\{ctx\.tenantId\}:\$\{date\}:\$\{locale\}`;/);
        expect(usecase).toMatch(/takeFlight\(cacheKey,/);
        const route = readFileSync(
            path.join(__dirname, '../../../src/app/api/t/[tenantSlug]/reports/field-briefing/route.ts'),
            'utf8',
        );
        const gate = route.indexOf('await assertAiExtraDataConsent(ctx.userId)');
        const read = route.indexOf('await getFieldBriefing(ctx)');
        expect(gate).toBeGreaterThan(0);
        expect(read).toBeGreaterThan(gate);
    });
});

describe('the budget reservation counts and never carries an answer', () => {
    beforeEach(() => {
        mockRedis = new RedisMock();
    });

    it('two people of one farm started together each get their own answer; the set holds only id:tokens', async () => {
        const a = makeRequestContext('EDITOR', { tenantId: 't1', userId: 'u-a' });
        const b = makeRequestContext('EDITOR', { tenantId: 't1', userId: 'u-b' });
        let seen: string[] = [];
        const [ra, rb] = await Promise.all([
            withAiBudget(a, 100, async () => {
                seen = await (mockRedis as InstanceType<typeof RedisMock>).zrange(reservationKey('t1'), 0, -1);
                return 'answer for u-a';
            }),
            withAiBudget(b, 100, async () => 'answer for u-b'),
        ]);
        expect([ra, rb]).toEqual(['answer for u-a', 'answer for u-b']);
        expect(seen.length).toBeGreaterThan(0);
        for (const member of seen) expect(member).toMatch(/^[0-9a-f-]{36}:\d+$/);
    });
});
