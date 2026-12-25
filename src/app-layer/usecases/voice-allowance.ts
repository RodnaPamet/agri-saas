/**
 * How much a person and a farm may dictate (#3901): 30 minutes a day for a
 * person, over all their farms, and 20 hours a month for a farm.
 *
 * ## Reserved in the DATABASE, before the call
 *
 * The seconds live in the ledger every AI path already writes, `AiUsageEvent`.
 * Its token budget reserves in Redis and goes on without a reservation when
 * Redis is away (`ai/budget-reservation.ts`); here the row itself is the
 * reservation. It is inserted under a lock on the person and on the farm, so
 * two requests at the edge of the limit cannot both read the old total, and
 * afterwards it is set to what was billed, or deleted when the call failed.
 *
 * A whole minute is always reserved, whatever the recording says about its own
 * length: that number is written by the caller. So the last part-minute of an
 * allowance cannot be used, and a process that dies mid-call leaves one minute
 * counted.
 *
 * Days and months are the FARM's (Europe/Sofia), so "again tomorrow" is true on
 * the clock the person reads.
 */
import { randomUUID } from 'crypto';

import { TASK_VOICE, VOICE_MAX_SECONDS } from '@/lib/speech/limits';
import type { RequestContext } from '@/app-layer/types';
import { farmDayRange, farmToday, farmWallClockToInstant } from '@/lib/calendar-day-key';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { codedForbidden } from '@/lib/errors/types';

export const VOICE_PERSON_DAY_SECONDS = 30 * 60;
export const VOICE_FARM_MONTH_SECONDS = 20 * 60 * 60;

/** $0.016 a minute, in the ledger's millionths of a dollar. */
const COST_MICROS_PER_MINUTE = 16_000;

/** The farm's month around `now`: its first instant, and the first of the next one. */
function farmMonth(now: Date): { start: Date; end: Date } {
    const [year, month] = farmToday(now).split('-').map(Number) as [number, number];
    const first = (y: number, m: number) =>
        farmWallClockToInstant(`${y}-${String(m).padStart(2, '0')}-01`, '00:00');
    return { start: first(year, month), end: month === 12 ? first(year + 1, 1) : first(year, month + 1) };
}

/**
 * Hold one minute, or refuse with `VOICE_LIMIT_REACHED`. The answer is the
 * reservation: settle it or release it.
 */
export async function reserveVoiceSeconds(ctx: RequestContext, now: Date = new Date()): Promise<string> {
    const day = farmDayRange(farmToday(now));
    const month = farmMonth(now);

    // Declared bypass: a person's day is summed over every farm they work in,
    // which one farm's transaction cannot see. Two sums leave this query.
    return runWithoutRls({ reason: 'voice-person-allowance' }, (client) =>
        client.$transaction(async (db) => {
            // Always the person first and then the farm, so two requests can
            // wait for each other but never deadlock.
            await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-person:${ctx.userId}`}))`;
            await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`voice-farm:${ctx.tenantId}`}))`;

            const seconds = async (whose: { userId: string } | { tenantId: string }, since: Date) =>
                (await db.aiUsageEvent.aggregate({
                    where: { ...whose, task: TASK_VOICE, createdAt: { gte: since } },
                    _sum: { billedSeconds: true },
                }))._sum.billedSeconds ?? 0;

            if ((await seconds({ userId: ctx.userId }, day.start)) + VOICE_MAX_SECONDS > VOICE_PERSON_DAY_SECONDS) {
                throw limitReached('person_day', day.end);
            }
            if ((await seconds({ tenantId: ctx.tenantId }, month.start)) + VOICE_MAX_SECONDS > VOICE_FARM_MONTH_SECONDS) {
                throw limitReached('farm_month', month.end);
            }

            const row = await db.aiUsageEvent.create({
                data: {
                    tenantId: ctx.tenantId,
                    userId: ctx.userId,
                    task: TASK_VOICE,
                    model: 'chirp_3',
                    backend: 'google-speech',
                    promptTokens: 0,
                    completionTokens: 0,
                    totalTokens: 0,
                    costMicros: 0,
                    // Random, not a hash of the sound: nothing about what was
                    // said is kept, not even a fingerprint.
                    promptHash: randomUUID(),
                    billedSeconds: VOICE_MAX_SECONDS,
                    createdAt: now,
                },
                select: { id: true },
            });
            return row.id;
        }),
    );
}

/**
 * 403 like the other spent budgets (`AI_BUDGET_EXCEEDED`), and not 429: that is
 * the rate limiter's answer, which a client retries in a few seconds.
 */
function limitReached(reason: 'person_day' | 'farm_month', availableAt: Date) {
    return codedForbidden('VOICE_LIMIT_REACHED', 'The dictation allowance is used up.', {
        reason,
        availableAt: availableAt.toISOString(),
    });
}

export async function settleVoiceSeconds(ctx: RequestContext, id: string, billedSeconds: number): Promise<void> {
    await runInTenantContext(ctx, (db) =>
        db.aiUsageEvent.updateMany({
            where: { id, tenantId: ctx.tenantId },
            data: { billedSeconds, costMicros: Math.round((billedSeconds * COST_MICROS_PER_MINUTE) / 60) },
        }),
    );
}

export async function releaseVoiceSeconds(ctx: RequestContext, id: string): Promise<void> {
    await runInTenantContext(ctx, (db) => db.aiUsageEvent.deleteMany({ where: { id, tenantId: ctx.tenantId } }));
}
