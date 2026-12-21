/**
 * P11.2 — the social SLO signals, EXECUTED: recorders write to a real
 * (mocked-in-memory) Redis, the readers fold the window back, and the verdict
 * is judged against `SOCIAL_SLO`. The verdict is what P11.8's rollback acts
 * on, so every arm that could trip — or fail to trip — a national launch is
 * asserted here, including the two that must NOT trip on noise.
 */
import RedisMock from 'ioredis-mock';
import {
    SOCIAL_SLO,
    apiBucketKey,
    evaluateSocialSlo,
    isSocialApiRoute,
    p95,
    readApiWindow,
    readDeliveryWindow,
    readOldestNoticeAgeMinutes,
    readRedisMemory,
    readSocialSlo,
    recordDeliveryLatency,
    recordSocialApiOutcome,
    type SocialSloReading,
} from '@/lib/slo/social-slo';

// The recorders are fire-and-forget; give the pipeline a turn to land.
const flush = () => new Promise((r) => setTimeout(r, 20));

function reading(over: Partial<SocialSloReading> = {}): SocialSloReading {
    return {
        delivery: {
            samples: 40,
            p95Ms: 300,
            byPath: { realtime: { samples: 40, p95Ms: 300 }, push: { samples: 0, p95Ms: null } },
        },
        api: { requests: 200, errors: 0 },
        redisMemory: { usedBytes: 100, maxBytes: 1000 },
        oldestNoticeAgeMinutes: null,
        ...over,
    };
}

describe('p95', () => {
    it('is nearest-rank, and null — never 0 — over nothing', () => {
        expect(p95([])).toBeNull();
        expect(p95([5])).toBe(5);
        const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
        expect(p95(hundred)).toBe(95);
        expect(p95([...hundred].reverse())).toBe(95);
    });
});

describe('route selection', () => {
    it('counts the social API and nothing else', () => {
        expect(isSocialApiRoute('/api/social/inbox')).toBe(true);
        expect(isSocialApiRoute('/api/social')).toBe(false);
        expect(isSocialApiRoute('/api/t/:tenantSlug/social/x')).toBe(false);
        expect(isSocialApiRoute('/api/readyz')).toBe(false);
    });
});

describe('recorders round-trip through Redis', () => {
    let redis: InstanceType<typeof RedisMock>;
    beforeEach(async () => {
        redis = new RedisMock();
        await redis.flushall();
    });

    it('delivery samples inside the window are read back per path', async () => {
        const now = Date.now();
        for (let i = 0; i < 30; i++) {
            recordDeliveryLatency(redis, { path: 'realtime', kind: 'dm', occurredAtMs: now - 100 }, now);
        }
        recordDeliveryLatency(redis, { path: 'push', kind: 'channel', occurredAtMs: now - 3_000 }, now);
        await flush();
        const r = await readDeliveryWindow(redis, now);
        expect(r.samples).toBe(31);
        expect(r.byPath.realtime).toEqual({ samples: 30, p95Ms: 100 });
        expect(r.byPath.push).toEqual({ samples: 1, p95Ms: 3_000 });
    });

    it('a sample recorded before the window is not read', async () => {
        const now = Date.now();
        const old = now - (SOCIAL_SLO.windowMinutes + 1) * 60_000;
        recordDeliveryLatency(redis, { path: 'realtime', kind: 'dm', occurredAtMs: old - 50 }, old);
        recordDeliveryLatency(redis, { path: 'realtime', kind: 'dm', occurredAtMs: now - 50 }, now);
        await flush();
        expect((await readDeliveryWindow(redis, now)).samples).toBe(1);
    });

    it('drops a negative latency (clock skew) rather than clamping it to a flattering 0', async () => {
        const now = Date.now();
        recordDeliveryLatency(redis, { path: 'realtime', kind: 'dm', occurredAtMs: now + 5_000 }, now);
        recordDeliveryLatency(redis, { path: 'push', kind: 'dm', occurredAtMs: Number.NaN }, now);
        await flush();
        expect((await readDeliveryWindow(redis, now)).samples).toBe(0);
    });

    it('two equal latencies are two samples, not one overwritten member', async () => {
        const now = Date.now();
        recordDeliveryLatency(redis, { path: 'realtime', kind: 'dm', occurredAtMs: now - 7 }, now);
        recordDeliveryLatency(redis, { path: 'realtime', kind: 'dm', occurredAtMs: now - 7 }, now);
        await flush();
        expect((await readDeliveryWindow(redis, now)).samples).toBe(2);
    });

    it('counts social 5xx and totals in minute buckets, and ignores other routes', async () => {
        const now = new Date('2026-12-21T10:04:30Z');
        const earlier = new Date('2026-12-21T10:01:10Z');
        recordSocialApiOutcome(redis, '/api/social/inbox', 200, now);
        recordSocialApiOutcome(redis, '/api/social/inbox', 503, now);
        recordSocialApiOutcome(redis, '/api/social/channels', 500, earlier);
        recordSocialApiOutcome(redis, '/api/t/:tenantSlug/journal', 500, now);
        recordSocialApiOutcome(redis, '/api/social/inbox', 404, now);
        await flush();
        expect(await redis.hgetall(apiBucketKey(now))).toEqual({ total: '3', errors: '1' });
        expect(await readApiWindow(redis, now)).toEqual({ requests: 4, errors: 2 });
        // A window of 3 minutes ending 10:04 does not reach 10:01.
        expect(await readApiWindow(redis, now, 3)).toEqual({ requests: 3, errors: 1 });
    });

    it('a recorder never throws, whatever it is handed', () => {
        expect(() =>
            recordDeliveryLatency({} as never, { path: 'push', kind: 'dm', occurredAtMs: 1 }),
        ).not.toThrow();
        expect(() => recordSocialApiOutcome(null, '/api/social/x', 500)).not.toThrow();
        const exploding = { pipeline: () => { throw new Error('boom'); } } as never;
        expect(() => recordSocialApiOutcome(exploding, '/api/social/x', 500)).not.toThrow();
    });
});

describe('Redis memory', () => {
    it('reads used_memory and maxmemory out of INFO memory', async () => {
        const info = '# Memory\r\nused_memory:52428800\r\nused_memory_human:50M\r\nmaxmemory:536870912\r\n';
        const r = await readRedisMemory({ pipeline: jest.fn(), info: jest.fn().mockResolvedValue(info) } as never);
        expect(r).toEqual({ usedBytes: 52428800, maxBytes: 536870912 });
    });
    it('refuses an INFO without the fields instead of reporting zero', async () => {
        await expect(
            readRedisMemory({ pipeline: jest.fn(), info: jest.fn().mockResolvedValue('# Memory\r\n') } as never),
        ).rejects.toThrow();
    });
});

describe('oldest unhandled notice', () => {
    it('asks for RECEIVED and TRIAGED, oldest first, and measures minutes', async () => {
        const findFirst = jest.fn().mockResolvedValue({ createdAt: new Date('2026-12-20T10:00:00Z') });
        const age = await readOldestNoticeAgeMinutes({ contentReport: { findFirst } }, new Date('2026-12-21T11:30:00Z'));
        expect(age).toBe(25 * 60 + 30);
        expect(findFirst).toHaveBeenCalledWith({
            where: { status: { in: ['RECEIVED', 'TRIAGED'] } },
            orderBy: { createdAt: 'asc' },
            select: { createdAt: true },
        });
    });
    it('an empty queue is null, not zero minutes', async () => {
        const findFirst = jest.fn().mockResolvedValue(null);
        expect(await readOldestNoticeAgeMinutes({ contentReport: { findFirst } })).toBeNull();
    });
});

describe('readSocialSlo fails each signal on its own', () => {
    it('a dead Redis reports unknown delivery and still reads the notice age', async () => {
        const deadRedis = {
            pipeline: () => ({ hmget() { return this; }, exec: () => Promise.reject(new Error('down')) }),
            zrangebyscore: () => Promise.reject(new Error('down')),
            info: () => Promise.reject(new Error('down')),
        } as never;
        const db = { contentReport: { findFirst: jest.fn().mockResolvedValue(null) } };
        const r = await readSocialSlo(deadRedis, db);
        expect(r.delivery).toBeNull();
        expect(r.api).toBeNull();
        expect(r.redisMemory).toBeNull();
        expect(r.oldestNoticeAgeMinutes).toBeNull();
    });
    it('a dead database is unknown, never an empty queue', async () => {
        const db = { contentReport: { findFirst: jest.fn().mockRejectedValue(new Error('down')) } };
        expect((await readSocialSlo(null, db)).oldestNoticeAgeMinutes).toBe('unknown');
        expect((await readSocialSlo(null, null)).oldestNoticeAgeMinutes).toBe('unknown');
    });
});

describe('evaluateSocialSlo — the verdict P11.8 acts on', () => {
    it('a healthy reading is ok with nothing breached', () => {
        const v = evaluateSocialSlo(reading());
        expect(v.state).toBe('ok');
        expect(v.breached).toEqual([]);
        expect(v.moderationQueue.state).toBe('empty');
        expect(v.redisMemory).toEqual({ state: 'ok', usedRatio: 0.1 });
    });

    it('delivery breaches ABOVE the threshold, not at it', () => {
        const at = (ms: number) =>
            evaluateSocialSlo(reading({
                delivery: { samples: 40, p95Ms: ms, byPath: { realtime: { samples: 40, p95Ms: ms }, push: { samples: 0, p95Ms: null } } },
            })).delivery.state;
        expect(at(SOCIAL_SLO.deliveryP95MaxMs)).toBe('ok');
        expect(at(SOCIAL_SLO.deliveryP95MaxMs + 1)).toBe('breached');
    });

    it('a slow PUSH path breaches even when realtime is fast and outnumbers it', () => {
        const v = evaluateSocialSlo(reading({
            delivery: {
                samples: 1000,
                p95Ms: 200,
                byPath: {
                    realtime: { samples: 975, p95Ms: 150 },
                    push: { samples: SOCIAL_SLO.minDeliverySamples, p95Ms: 4_000 },
                },
            },
        }));
        expect(v.delivery.state).toBe('breached');
        expect(v.breached).toEqual(['delivery']);
        expect(v.state).toBe('breached');
    });

    it('too few samples is INSUFFICIENT, never ok and never breached', () => {
        const few = SOCIAL_SLO.minDeliverySamples - 1;
        const v = evaluateSocialSlo(reading({
            delivery: { samples: few, p95Ms: 9_999, byPath: { realtime: { samples: few, p95Ms: 9_999 }, push: { samples: 0, p95Ms: null } } },
            api: { requests: SOCIAL_SLO.minApiRequests - 1, errors: 30 },
        }));
        expect(v.delivery.state).toBe('insufficient');
        expect(v.apiErrors.state).toBe('insufficient');
        expect(v.state).toBe('ok');
    });

    it('the API error rate breaches above 1% with enough requests', () => {
        const at = (errors: number) =>
            evaluateSocialSlo(reading({ api: { requests: 1000, errors } })).apiErrors;
        expect(at(10)).toMatchObject({ state: 'ok', errorRate: 0.01 });
        expect(at(11)).toMatchObject({ state: 'breached', errorRate: 0.011 });
    });

    it('the notice queue breaches past 24 hours', () => {
        const at = (m: number) => evaluateSocialSlo(reading({ oldestNoticeAgeMinutes: m })).moderationQueue.state;
        expect(at(SOCIAL_SLO.noticeMaxAgeMinutes)).toBe('ok');
        expect(at(SOCIAL_SLO.noticeMaxAgeMinutes + 1)).toBe('breached');
        expect(evaluateSocialSlo(reading({ oldestNoticeAgeMinutes: 'unknown' })).moderationQueue.state).toBe('unknown');
    });

    it('Redis memory is reported and alerted on but is NOT a launch trigger', () => {
        const v = evaluateSocialSlo(reading({ redisMemory: { usedBytes: 950, maxBytes: 1000 } }));
        expect(v.redisMemory).toEqual({ state: 'high', usedRatio: 0.95 });
        expect(v.state).toBe('ok');
        expect(v.breached).toEqual([]);
        expect(evaluateSocialSlo(reading({ redisMemory: { usedBytes: 5, maxBytes: 0 } })).redisMemory.state).toBe('unbounded');
    });

    it('is unknown only when NOTHING could be judged, and one readable breach still breaches', () => {
        const dark = evaluateSocialSlo({ delivery: null, api: null, redisMemory: null, oldestNoticeAgeMinutes: 'unknown' });
        expect(dark.state).toBe('unknown');
        const onlyQueue = evaluateSocialSlo({ delivery: null, api: null, redisMemory: null, oldestNoticeAgeMinutes: 99_999 });
        expect(onlyQueue.state).toBe('breached');
        expect(onlyQueue.breached).toEqual(['moderationQueue']);
    });
});
