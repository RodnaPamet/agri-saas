/**
 * Cadastre lookup by identifier (#3307) — the short-lived state, in Redis.
 *
 *   - **in flight**: which settlements have an index job queued or running.
 *     One sorted set, member = ЕКАТТЕ, score = when it was claimed or last
 *     heard from (the running job refreshes it, `refreshSettlementFetch`). It
 *     tells a request that a settlement is already being fetched, so it is
 *     `pending` without being started again, and it keeps the queue as short
 *     as `CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT`. The bound on walks RUNNING
 *     at once is structural — the job's own worker has that concurrency
 *     (`CADASTRE_LOOKUP_QUEUE_NAME`) — so a claim that goes stale can never
 *     let more walks run, only let one more job wait.
 *   - **recently failed**: one key per settlement whose fetch or index build
 *     failed, for `CADASTRE_LOOKUP_FAILURE_TTL_SECONDS` — the negative cache
 *     that stops every request from walking a failing portal again.
 *
 * Both are small and expire on their own. The index itself is in Postgres —
 * `lookup-index.ts` says why it cannot be here.
 *
 * Every call has a short budget and answers `null` rather than throw when
 * Redis is unavailable or slow: the caller reports `unavailable` for what it
 * could not decide, because without Redis no job can be queued either.
 *
 * @module lib/cadastre/lookup-state
 */
import type Redis from 'ioredis';

import { getRedis } from '@/lib/redis';
import { logger } from '@/lib/observability/logger';
import {
    CADASTRE_LOOKUP_CLAIM_STALE_MS,
    CADASTRE_LOOKUP_FAILURE_TTL_SECONDS,
    CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT,
} from './lookup-index';

const PREFIX = 'cadastre:lookup:v2';

/** The in-flight sorted set (member = ЕКАТТЕ, score = claim time in ms). */
export const CADASTRE_LOOKUP_IN_FLIGHT_KEY = `${PREFIX}:in-flight`;

/** The negative-cache key of one settlement. */
export function cadastreLookupFailureKey(ekatte: string): string {
    return `${PREFIX}:failed:${ekatte}`;
}

/**
 * A request-path budget. The shared client's `commandTimeout` is five seconds,
 * and with `maxRetriesPerRequest: null` a command issued while Redis is
 * reconnecting waits in the offline queue — so without this a sick Redis would
 * hold a lookup open far longer than the answer is worth.
 */
const BUDGET_MS = 750;

/**
 * `p`, or `null` if it has not settled within `ms`. Exported for the lookup's
 * one other Redis-backed call, queueing the job, which needs the same bound.
 */
export async function withinBudget<T>(p: Promise<T>, ms: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<null>((resolve) => {
                timer = setTimeout(() => resolve(null), ms);
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

function withBudget<T>(p: Promise<T>): Promise<T | null> {
    return withinBudget(p, BUDGET_MS);
}

/**
 * Claim one settlement for a fetch, atomically. Returns
 *   1 — claimed: the caller must queue the job (and the job releases it);
 *   0 — already in flight: someone else's job will answer it;
 *   2 — at capacity: too many settlements in flight; try again later;
 *   3 — recently failed: the settlement is inside its negative-cache window.
 *
 * One script, because "is it already claimed / how many are in flight / add
 * it" across three round-trips lets two concurrent requests both see room and
 * both start — the bound would be a suggestion. The failure key is read HERE
 * as well as before the claim: a job records its failure before it releases
 * its claim, so a request that read "no failure" a moment earlier and claims
 * after the release would otherwise start a second walk of a failing portal
 * inside the window. Inside the script that ordering makes the race
 * impossible. Claims older than the stale cutoff are dropped first, so a job
 * that died without releasing frees its slot after
 * `CADASTRE_LOOKUP_CLAIM_STALE_MS`. The set's own expiry is pushed out on
 * every claim, so it disappears once nothing has been claimed for that long.
 */
const CLAIM_SCRIPT = `
local key         = KEYS[1]
local failedKey   = KEYS[2]
local now         = tonumber(ARGV[1])
local staleBefore = tonumber(ARGV[2])
local cap         = tonumber(ARGV[3])
local member      = ARGV[4]
local ttlMs       = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', key, '-inf', staleBefore)
if redis.call('ZSCORE', key, member) then
    return 0
end
if redis.call('EXISTS', failedKey) == 1 then
    return 3
end
if redis.call('ZCARD', key) >= cap then
    return 2
end
redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, ttlMs)
return 1
`;

/**
 * Registered with `defineCommand`, as `redisBucket.ts` does: EVALSHA with an
 * automatic EVAL fallback, and no literal `.eval(` for the CSP guard to read
 * as JavaScript evaluation.
 */
interface RedisWithClaim {
    cadastreLookupClaim(
        key: string,
        failedKey: string,
        now: string,
        staleBefore: string,
        cap: string,
        member: string,
        ttlMs: string,
    ): Promise<number>;
}

const defined = new WeakSet<object>();

function clientWithClaim(): (Redis & RedisWithClaim) | null {
    const client = getRedis();
    if (!client) return null;
    if (!defined.has(client)) {
        client.defineCommand('cadastreLookupClaim', { numberOfKeys: 2, lua: CLAIM_SCRIPT });
        defined.add(client);
    }
    return client as Redis & RedisWithClaim;
}

export type SettlementClaim = 'claimed' | 'in-flight' | 'at-capacity' | 'recently-failed';

/** Claim `ekatte` for a fetch, or `null` when Redis cannot answer. */
export async function claimSettlementFetch(
    ekatte: string,
    now: number = Date.now(),
): Promise<SettlementClaim | null> {
    const redis = clientWithClaim();
    if (!redis) return null;
    try {
        const raw = await withBudget(
            redis.cadastreLookupClaim(
                CADASTRE_LOOKUP_IN_FLIGHT_KEY,
                cadastreLookupFailureKey(ekatte),
                String(now),
                String(now - CADASTRE_LOOKUP_CLAIM_STALE_MS),
                String(CADASTRE_LOOKUP_MAX_FETCHES_IN_FLIGHT),
                ekatte,
                String(CADASTRE_LOOKUP_CLAIM_STALE_MS),
            ),
        );
        if (raw === null) return null;
        const code = Number(raw);
        if (code === 1) return 'claimed';
        if (code === 0) return 'in-flight';
        if (code === 2) return 'at-capacity';
        if (code === 3) return 'recently-failed';
        return null;
    } catch (err) {
        logger.warn('cadastre.lookup_state_error', {
            component: 'cadastre',
            op: 'claim',
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

/**
 * The running job's heartbeat: (re)write its claim with the current time, so a
 * walk that takes longer than `CADASTRE_LOOKUP_CLAIM_STALE_MS` — a slow portal,
 * 150–300 reads at up to 20 s each — keeps counting as in flight. A plain
 * ZADD rather than "only if present": a job that waited in the queue past the
 * stale cutoff, or that BullMQ re-ran after a worker restart, IS in flight
 * while it runs, whether or not its original claim survived. Best-effort.
 */
export async function refreshSettlementFetch(ekatte: string, now: number = Date.now()): Promise<void> {
    const redis = getRedis();
    if (!redis) return;
    try {
        await withBudget(
            redis
                .multi()
                .zadd(CADASTRE_LOOKUP_IN_FLIGHT_KEY, now, ekatte)
                .pexpire(CADASTRE_LOOKUP_IN_FLIGHT_KEY, CADASTRE_LOOKUP_CLAIM_STALE_MS)
                .exec(),
        );
    } catch (err) {
        logger.warn('cadastre.lookup_state_error', {
            component: 'cadastre',
            op: 'refresh',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/** Release a claim. Best-effort: an unreleased claim goes stale on its own. */
export async function releaseSettlementFetch(ekatte: string): Promise<void> {
    const redis = getRedis();
    if (!redis) return;
    try {
        await withBudget(redis.zrem(CADASTRE_LOOKUP_IN_FLIGHT_KEY, ekatte));
    } catch (err) {
        logger.warn('cadastre.lookup_state_error', {
            component: 'cadastre',
            op: 'release',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * Which of `ekattes` failed recently: the set of those still inside their
 * negative-cache window, or `null` when Redis cannot answer.
 */
export async function recentlyFailedSettlements(ekattes: readonly string[]): Promise<Set<string> | null> {
    if (ekattes.length === 0) return new Set();
    const redis = getRedis();
    if (!redis) return null;
    try {
        const values = await withBudget(redis.mget(...ekattes.map(cadastreLookupFailureKey)));
        if (values === null) return null;
        return new Set(ekattes.filter((_, i) => values[i] !== null && values[i] !== undefined));
    } catch (err) {
        logger.warn('cadastre.lookup_state_error', {
            component: 'cadastre',
            op: 'read-failures',
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

/**
 * Remember that `ekatte`'s fetch or index build failed. The value is the
 * reason, for an operator reading Redis; nothing parses it.
 */
export async function recordSettlementFailure(ekatte: string, reason: string): Promise<void> {
    const redis = getRedis();
    if (!redis) return;
    try {
        await withBudget(
            redis.set(cadastreLookupFailureKey(ekatte), reason, 'EX', CADASTRE_LOOKUP_FAILURE_TTL_SECONDS),
        );
    } catch (err) {
        logger.warn('cadastre.lookup_state_error', {
            component: 'cadastre',
            op: 'record-failure',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/** Forget a failure once the settlement has been indexed. */
export async function clearSettlementFailure(ekatte: string): Promise<void> {
    const redis = getRedis();
    if (!redis) return;
    try {
        await withBudget(redis.del(cadastreLookupFailureKey(ekatte)));
    } catch (err) {
        logger.warn('cadastre.lookup_state_error', {
            component: 'cadastre',
            op: 'clear-failure',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}
