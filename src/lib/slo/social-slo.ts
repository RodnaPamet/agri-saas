/**
 * The social SLOs (P11.2, #1202) — one module for the signals, their
 * thresholds and the verdict.
 *
 * ## Why one module holds all three halves
 *
 * The same thresholds are read by three consumers: `/api/readyz`'s
 * `socialSlo` capability (which the GCP alerts in `infra/alerts/social-slo.yml`
 * probe), `docs/slos.md` (which states them for people), and P11.8's launch
 * rollback guard (which acts on them). Three spellings of "delivery p95 above
 * two seconds" is how the alert fires at one number and the rollback at
 * another. So the numbers live in {@link SOCIAL_SLO} and the verdict in
 * {@link evaluateSocialSlo}; nobody restates either.
 *
 * ## The four signals, and where each is measured
 *
 *   - **Delivery latency** — from the moment a direct message or channel post
 *     is COMMITTED (its `createdAt`) to the moment it leaves for the
 *     recipient, on two paths:
 *       · `realtime` — the bus message arriving at a process holding a live
 *         stream for that person (`notification-bus.ts`). Recorded once per
 *         message per process, and only when somebody is listening: with no
 *         subscriber there is nothing being delivered, so nothing to time.
 *       · `push` — `person-push-send` finishing with at least one transport
 *         delivered. A push HELD by quiet hours returns before that line and
 *         is never sampled: a deliberate eight-hour delay is not latency.
 *     Samples go to one Redis sorted set, scored by when they were recorded,
 *     trimmed to {@link DELIVERY_SAMPLE_CAP} and an hour of history.
 *   - **`/api/social/**` error rate** — 5xx over all responses, from a
 *     per-MINUTE hash written beside the hourly route-outcome counter in
 *     `recordRequestMetrics`. Minute buckets, not that hourly one, because the
 *     rollback has five minutes to act and an hourly bucket would average a
 *     bad five minutes into a good hour. 4xx are not errors here: a 403 for a
 *     suspended account or a 404 for a blocked person is the product working.
 *     Nor is a `ServerBusyError` 503, which is not sampled at all: one person
 *     sending many files together can cause it.
 *   - **Oldest unhandled DSA notice** — `ContentReport` rows still `RECEIVED`
 *     or `TRIAGED`, oldest `createdAt`, against OD10's 24 hours. Read from the
 *     database every time, never cached: it is the regulator-visible one.
 *   - **Redis memory** — `used_memory / maxmemory` from `INFO memory`. Redis
 *     runs `noeviction` (BullMQ, rate limits), so at 100% every WRITE fails —
 *     queues, counters, sessions' rate-limit buckets. A warning, not a launch
 *     trigger: narrowing flags does not free memory.
 *
 * ## A zero needs its denominator
 *
 * Every reading carries its sample count, and a signal with too few samples
 * reports `insufficient`, never `ok`. Ten requests with one 500 is a 10%
 * error rate and means nothing; a rollback that fired on it would close the
 * launch on noise. Equally, `ok` over zero samples would read as health while
 * the measurement was dark — the shape this repo keeps finding.
 *
 * ## Never fails anything it measures
 *
 * Both recorders are fire-and-forget and swallow every error, synchronous or
 * not, for `route-outcomes.ts`'s reason: several suites stub `@/lib/redis`
 * with partial doubles, and a counter that can fail the request it counts is
 * worse than no counter.
 */
import type Redis from 'ioredis';

/** The thresholds. Read by readyz, the docs guard and the rollback guard. */
export const SOCIAL_SLO = {
    /** OD29 / P11.8: delivery p95 above this returns the launch to cohort. */
    deliveryP95MaxMs: 2_000,
    /** OD10: a DSA notice is handled within 24 hours. */
    noticeMaxAgeMinutes: 24 * 60,
    /** P11.8: more than 1% of `/api/social/**` responses are 5xx. */
    apiErrorRateMax: 0.01,
    /** Warn while there is still room to act; `noeviction` fails writes at 100%. */
    redisMemoryHighRatio: 0.8,
    /** The rolling window every rate and percentile is computed over. */
    windowMinutes: 5,
    /** Fewer deliveries than this in the window is `insufficient`, not a p95. */
    minDeliverySamples: 20,
    /** Fewer social API responses than this in the window is `insufficient`. */
    minApiRequests: 50,
} as const;

export const DELIVERY_KEY = 'slo:social:delivery:v1';
export const API_BUCKET_PREFIX = 'slo:social:api:v1';
/** Newest samples kept; a busy hour keeps the last 5 000 deliveries. */
export const DELIVERY_SAMPLE_CAP = 5_000;
const DELIVERY_HISTORY_MS = 60 * 60 * 1000;
const KEY_TTL_SECONDS = 2 * 60 * 60;

export type DeliveryPath = 'realtime' | 'push';
export type DeliveryKind = 'dm' | 'channel';

type RedisLike = Pick<Redis, 'pipeline'> & Partial<Pick<Redis, 'zrangebyscore' | 'info'>>;

/** The minute bucket key for `at`, UTC. */
export function apiBucketKey(at: Date): string {
    // `2026-12-21T09:41:03.123Z`.slice(0, 16) → `2026-12-21T09:41`
    return `${API_BUCKET_PREFIX}:${at.toISOString().slice(0, 16)}`;
}

/** Whether a NORMALISED route belongs to the social API. */
export function isSocialApiRoute(route: string): boolean {
    return route.startsWith('/api/social/');
}

/**
 * Record one delivery. `occurredAtMs` is the write's commit time (its
 * `createdAt`); the latency is measured to `now`. A negative or absurd value
 * — a clock skew between containers, a payload from a stale image — is
 * dropped rather than clamped, because a clamped zero would flatter the p95.
 */
export function recordDeliveryLatency(
    redis: RedisLike | null | undefined,
    sample: { path: DeliveryPath; kind: DeliveryKind; occurredAtMs: number },
    now: number = Date.now(),
): void {
    try {
        if (!redis || typeof redis.pipeline !== 'function') return;
        const ms = now - sample.occurredAtMs;
        if (!Number.isFinite(ms) || ms < 0 || ms > DELIVERY_HISTORY_MS) return;
        // The member must be unique or ZADD overwrites a same-valued sample;
        // the random tail is what makes two equal latencies two samples.
        const member = `${Math.round(ms)}|${sample.path}|${sample.kind}|${now}|${Math.random()
            .toString(36)
            .slice(2, 8)}`;
        void redis
            .pipeline()
            .zadd(DELIVERY_KEY, now, member)
            .zremrangebyscore(DELIVERY_KEY, '-inf', now - DELIVERY_HISTORY_MS)
            .zremrangebyrank(DELIVERY_KEY, 0, -(DELIVERY_SAMPLE_CAP + 1))
            .expire(DELIVERY_KEY, KEY_TTL_SECONDS)
            .exec()
            .catch(() => undefined);
    } catch {
        // see the module docblock: a measurement never fails what it measures
    }
}

/** Record one finished `/api/social/**` response. Non-social routes are ignored. */
export function recordSocialApiOutcome(
    redis: RedisLike | null | undefined,
    route: string,
    status: number,
    now: Date = new Date(),
): void {
    try {
        if (!isSocialApiRoute(route)) return;
        if (!redis || typeof redis.pipeline !== 'function') return;
        const key = apiBucketKey(now);
        const p = redis.pipeline().hincrby(key, 'total', 1);
        if (status >= 500) p.hincrby(key, 'errors', 1);
        void p
            .expire(key, KEY_TTL_SECONDS)
            .exec()
            .catch(() => undefined);
    } catch {
        // see the module docblock
    }
}

// ── reading ────────────────────────────────────────────────────────────

export interface DeliveryReading {
    samples: number;
    p95Ms: number | null;
    byPath: Record<DeliveryPath, { samples: number; p95Ms: number | null }>;
}

export interface ApiErrorReading {
    requests: number;
    errors: number;
}

export interface RedisMemoryReading {
    usedBytes: number;
    /** 0 when Redis reports no `maxmemory` — unbounded, so no ratio exists. */
    maxBytes: number;
}

export interface SocialSloReading {
    /** `null` is "could not read", which is never the same as zero. */
    delivery: DeliveryReading | null;
    api: ApiErrorReading | null;
    redisMemory: RedisMemoryReading | null;
    /** Minutes since the oldest unhandled notice arrived; `null` when there is none. */
    oldestNoticeAgeMinutes: number | null | 'unknown';
}

/** Nearest-rank p95. Empty → null, never 0. */
export function p95(values: number[]): number | null {
    if (values.length === 0) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const rank = Math.ceil(0.95 * sorted.length);
    return sorted[rank - 1];
}

export async function readDeliveryWindow(
    redis: RedisLike,
    now: number = Date.now(),
    windowMinutes: number = SOCIAL_SLO.windowMinutes,
): Promise<DeliveryReading> {
    if (typeof redis.zrangebyscore !== 'function') throw new Error('redis client cannot read');
    const members = await redis.zrangebyscore(
        DELIVERY_KEY,
        now - windowMinutes * 60_000,
        '+inf',
    );
    const all: number[] = [];
    const byPath: Record<DeliveryPath, number[]> = { realtime: [], push: [] };
    for (const m of members) {
        const [msText, path] = m.split('|');
        const ms = Number(msText);
        if (!Number.isFinite(ms)) continue;
        all.push(ms);
        if (path === 'realtime' || path === 'push') byPath[path].push(ms);
    }
    return {
        samples: all.length,
        p95Ms: p95(all),
        byPath: {
            realtime: { samples: byPath.realtime.length, p95Ms: p95(byPath.realtime) },
            push: { samples: byPath.push.length, p95Ms: p95(byPath.push) },
        },
    };
}

export async function readApiWindow(
    redis: RedisLike,
    now: Date = new Date(),
    windowMinutes: number = SOCIAL_SLO.windowMinutes,
): Promise<ApiErrorReading> {
    const p = redis.pipeline();
    for (let i = 0; i < windowMinutes; i++) {
        p.hmget(apiBucketKey(new Date(now.getTime() - i * 60_000)), 'total', 'errors');
    }
    const results = (await p.exec()) ?? [];
    let requests = 0;
    let errors = 0;
    for (const [err, value] of results) {
        if (err) throw err;
        const [total, errs] = (value as (string | null)[]) ?? [];
        requests += Number(total ?? 0) || 0;
        errors += Number(errs ?? 0) || 0;
    }
    return { requests, errors };
}

export async function readRedisMemory(redis: RedisLike): Promise<RedisMemoryReading> {
    if (typeof redis.info !== 'function') throw new Error('redis client cannot read');
    const text = await redis.info('memory');
    const field = (name: string): number => {
        const m = new RegExp(`^${name}:(\\d+)`, 'm').exec(text);
        if (!m) throw new Error(`INFO memory carries no ${name}`);
        return Number(m[1]);
    };
    return { usedBytes: field('used_memory'), maxBytes: field('maxmemory') };
}

type NoticeReader = {
    contentReport: {
        findFirst(args: {
            where: { status: { in: ('RECEIVED' | 'TRIAGED')[] } };
            orderBy: { createdAt: 'asc' };
            select: { createdAt: true };
        }): Promise<{ createdAt: Date } | null>;
    };
};

/** Minutes the oldest unhandled notice has waited, or null when the queue is empty. */
export async function readOldestNoticeAgeMinutes(
    db: NoticeReader,
    now: Date = new Date(),
): Promise<number | null> {
    const oldest = await db.contentReport.findFirst({
        where: { status: { in: ['RECEIVED', 'TRIAGED'] } },
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true },
    });
    if (!oldest) return null;
    return Math.max(0, Math.floor((now.getTime() - oldest.createdAt.getTime()) / 60_000));
}

/**
 * Read every signal. Each one fails independently into `null`/`'unknown'`, so
 * a Redis incident reports unknown delivery rather than hiding the notice age.
 */
export async function readSocialSlo(
    redis: RedisLike | null,
    db: NoticeReader | null,
    now: Date = new Date(),
): Promise<SocialSloReading> {
    const settle = async <T>(fn: () => Promise<T>): Promise<T | null> => {
        try {
            return await fn();
        } catch {
            return null;
        }
    };
    const [delivery, api, redisMemory, notice] = await Promise.all([
        redis ? settle(() => readDeliveryWindow(redis, now.getTime())) : null,
        redis ? settle(() => readApiWindow(redis, now)) : null,
        redis ? settle(() => readRedisMemory(redis)) : null,
        db
            ? readOldestNoticeAgeMinutes(db, now).catch(() => 'unknown' as const)
            : ('unknown' as const),
    ]);
    return { delivery, api, redisMemory, oldestNoticeAgeMinutes: notice };
}

// ── verdict ────────────────────────────────────────────────────────────

export type SignalState = 'ok' | 'breached' | 'insufficient' | 'unknown';

export interface SocialSloVerdict {
    /**
     * `breached` when ANY launch trigger is breached. Redis memory is not a
     * trigger — it is reported, and alerted on, but narrowing flags frees none.
     */
    state: 'ok' | 'breached' | 'unknown';
    breached: ('delivery' | 'moderationQueue' | 'apiErrors')[];
    delivery: { state: SignalState; p95Ms: number | null; samples: number; realtimeP95Ms: number | null; pushP95Ms: number | null };
    moderationQueue: { state: 'ok' | 'breached' | 'empty' | 'unknown'; oldestAgeMinutes: number | null };
    apiErrors: { state: SignalState; requests: number; errors: number; errorRate: number | null };
    redisMemory: { state: 'ok' | 'high' | 'unbounded' | 'unknown'; usedRatio: number | null };
}

function pathState(samples: number, value: number | null): SignalState {
    if (samples < SOCIAL_SLO.minDeliverySamples || value === null) return 'insufficient';
    return value > SOCIAL_SLO.deliveryP95MaxMs ? 'breached' : 'ok';
}

/**
 * The one verdict. Delivery is judged PER PATH — a slow push hidden inside a
 * fast realtime majority is still a slow delivery to a person with the app
 * closed — and breaches when either path with enough samples breaches.
 */
export function evaluateSocialSlo(r: SocialSloReading): SocialSloVerdict {
    // delivery
    let delivery: SocialSloVerdict['delivery'];
    if (!r.delivery) {
        delivery = { state: 'unknown', p95Ms: null, samples: 0, realtimeP95Ms: null, pushP95Ms: null };
    } else {
        const rt = pathState(r.delivery.byPath.realtime.samples, r.delivery.byPath.realtime.p95Ms);
        const pu = pathState(r.delivery.byPath.push.samples, r.delivery.byPath.push.p95Ms);
        const state: SignalState =
            rt === 'breached' || pu === 'breached'
                ? 'breached'
                : rt === 'ok' || pu === 'ok'
                  ? 'ok'
                  : 'insufficient';
        delivery = {
            state,
            p95Ms: r.delivery.p95Ms,
            samples: r.delivery.samples,
            realtimeP95Ms: r.delivery.byPath.realtime.p95Ms,
            pushP95Ms: r.delivery.byPath.push.p95Ms,
        };
    }

    // moderation queue
    let moderationQueue: SocialSloVerdict['moderationQueue'];
    if (r.oldestNoticeAgeMinutes === 'unknown') {
        moderationQueue = { state: 'unknown', oldestAgeMinutes: null };
    } else if (r.oldestNoticeAgeMinutes === null) {
        moderationQueue = { state: 'empty', oldestAgeMinutes: null };
    } else {
        moderationQueue = {
            state: r.oldestNoticeAgeMinutes > SOCIAL_SLO.noticeMaxAgeMinutes ? 'breached' : 'ok',
            oldestAgeMinutes: r.oldestNoticeAgeMinutes,
        };
    }

    // api errors
    let apiErrors: SocialSloVerdict['apiErrors'];
    if (!r.api) {
        apiErrors = { state: 'unknown', requests: 0, errors: 0, errorRate: null };
    } else {
        const errorRate = r.api.requests > 0 ? r.api.errors / r.api.requests : null;
        apiErrors = {
            state:
                r.api.requests < SOCIAL_SLO.minApiRequests || errorRate === null
                    ? 'insufficient'
                    : errorRate > SOCIAL_SLO.apiErrorRateMax
                      ? 'breached'
                      : 'ok',
            requests: r.api.requests,
            errors: r.api.errors,
            errorRate: errorRate === null ? null : Math.round(errorRate * 10_000) / 10_000,
        };
    }

    // redis memory
    let redisMemory: SocialSloVerdict['redisMemory'];
    if (!r.redisMemory) {
        redisMemory = { state: 'unknown', usedRatio: null };
    } else if (r.redisMemory.maxBytes <= 0) {
        redisMemory = { state: 'unbounded', usedRatio: null };
    } else {
        const usedRatio = Math.round((r.redisMemory.usedBytes / r.redisMemory.maxBytes) * 1000) / 1000;
        redisMemory = {
            state: usedRatio >= SOCIAL_SLO.redisMemoryHighRatio ? 'high' : 'ok',
            usedRatio,
        };
    }

    const breached: SocialSloVerdict['breached'] = [];
    if (delivery.state === 'breached') breached.push('delivery');
    if (moderationQueue.state === 'breached') breached.push('moderationQueue');
    if (apiErrors.state === 'breached') breached.push('apiErrors');

    // `unknown` only when NOTHING could be judged: one readable breach is a
    // breach, and a reading that is merely quiet is `ok`, not unknown.
    const allUnknown =
        delivery.state === 'unknown' &&
        moderationQueue.state === 'unknown' &&
        apiErrors.state === 'unknown';

    return {
        state: breached.length > 0 ? 'breached' : allUnknown ? 'unknown' : 'ok',
        breached,
        delivery,
        moderationQueue,
        apiErrors,
        redisMemory,
    };
}
