/**
 * A monthly budget that also counts the calls still running.
 *
 * `assertAiBudget` sums the usage LEDGER, and a row lands there only after the
 * model has answered. So calls started together all read the same total and all
 * pass, and a farm just under its limit could run many more calls than the
 * limit allows. `withAiBudget` reserves an estimate in Redis first, so a later
 * call sees the earlier ones either as reservations or as ledger rows.
 *
 * ## The order is the argument
 *
 * reserve → read the ledger → call → write the ledger → release. A concurrent
 * call is therefore always visible in one of the two places. Reading the
 * ledger before reserving would leave a gap where it is in neither.
 *
 * ## What an honest farm sees
 *
 * - A call with nothing else in flight is judged exactly as before.
 * - A reservation that is never released (the process died mid-call) expires
 *   by itself after `RESERVATION_TTL_MS`, and only matters to a farm that is
 *   already within that amount of its limit.
 * - The refusal is `AI_BUDGET_IN_USE` ("try again in a moment"), never
 *   `AI_BUDGET_EXCEEDED`, whose sentence says the month is spent.
 *
 * Redis absent, slow or failing means no reservation and the ledger check
 * alone, which is what there was before.
 */
import { randomUUID } from 'node:crypto';

import type { RequestContext } from '@/app-layer/types';
import { codedClientError } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { getRedis } from '@/lib/redis';

import { assertAiBudget, type AiBudgetStatus } from './budget';

/** Longer than a normal call including one retry; short enough to forget a crash. */
export const RESERVATION_TTL_MS = 5 * 60 * 1000;

/** How long a call may wait for Redis before it proceeds without a reservation. */
const REDIS_WAIT_MS = 1_000;

export function reservationKey(tenantId: string): string {
    return `ai:inflight:${tenantId}`;
}

interface Reservation {
    /** Tokens other running calls of this farm have reserved. */
    othersInFlight: number;
    release: () => Promise<void>;
}

const NONE: Reservation = { othersInFlight: 0, release: async () => undefined };

/** Resolves to `null` instead of hanging on a Redis that does not answer. */
async function withinWait<T>(work: Promise<T>): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), REDIS_WAIT_MS);
    });
    try {
        return await Promise.race([work, late]);
    } finally {
        clearTimeout(timer);
    }
}

/** Sum the `<id>:<tokens>` members of the farm's in-flight set. */
function sumReserved(members: unknown): number {
    if (!Array.isArray(members)) return 0;
    return members.reduce<number>((sum, member) => {
        const tokens = Number(String(member).split(':')[1]);
        return Number.isFinite(tokens) ? sum + tokens : sum;
    }, 0);
}

async function reserve(tenantId: string, estimatedTokens: number): Promise<Reservation> {
    const redis = getRedis();
    if (!redis) return NONE;

    const key = reservationKey(tenantId);
    const member = `${randomUUID()}:${Math.max(1, Math.ceil(estimatedTokens))}`;
    const now = Date.now();
    // Sent after the reservation on the same connection, so Redis applies it
    // second even when we stopped waiting for the first.
    const release = async () => {
        try {
            await withinWait(redis.zrem(key, member));
        } catch {
            // The entry expires by its own score.
        }
    };

    try {
        // MULTI, so drop-expired, read-the-others and add-mine are one step:
        // two calls arriving together cannot both read an empty set.
        const replies = await withinWait(
            redis
                .multi()
                .zremrangebyscore(key, '-inf', now)
                .zrange(key, 0, -1)
                .zadd(key, now + RESERVATION_TTL_MS, member)
                .pexpire(key, RESERVATION_TTL_MS)
                .exec(),
        );
        if (!replies) return { othersInFlight: 0, release };
        const failed = replies.find(([err]) => err)?.[0];
        if (failed) throw failed;
        return { othersInFlight: sumReserved(replies[1]?.[1]), release };
    } catch (err) {
        logger.warn('AI budget reservation unavailable; checking the ledger alone', {
            component: 'ai.budget-reservation',
            tenantId,
            error: err instanceof Error ? err.message : String(err),
        });
        return { othersInFlight: 0, release };
    }
}

/**
 * Assert the farm's AI budget, counting what its other calls have reserved,
 * and hold a reservation while `run` executes.
 *
 * `run` must WRITE THE LEDGER before it returns: the reservation is released
 * right after, and a call that recorded later would be invisible in between.
 *
 * @param estimatedTokens an upper estimate of what the call may cost.
 */
export async function withAiBudget<T>(
    ctx: RequestContext,
    estimatedTokens: number,
    run: (status: AiBudgetStatus) => Promise<T>,
): Promise<T> {
    const reservation = await reserve(ctx.tenantId, estimatedTokens);
    try {
        const status = await assertAiBudget(ctx);
        if (
            reservation.othersInFlight > 0 &&
            status?.limit != null &&
            status.used + reservation.othersInFlight >= status.limit
        ) {
            throw codedClientError(
                409,
                'AI_BUDGET_IN_USE',
                'Other AI requests from this farm are still running. Try again in a moment.',
            );
        }
        return await run(status);
    } finally {
        await reservation.release();
    }
}
