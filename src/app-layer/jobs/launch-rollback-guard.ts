/**
 * The launch rollback guard (P11.8, #1202, OD29).
 *
 * Every minute, while a launch is OPEN, it reads the three launch triggers
 * through `evaluateSocialSlo`, the same verdict `/api/readyz` reports:
 *   - delivery p95 above 2 s, on either path;
 *   - the oldest unhandled DSA notice older than 24 h;
 *   - more than 1% of `/api/social/**` responses being 5xx.
 * On a breach of delivery or the API error rate it returns the launch to cohort through `rollbackLaunch`, which
 * restores the pre-launch snapshot and records `LAUNCH_ROLLED_BACK` in the
 * `launch` chain. It then mails platform staff.
 *
 * ## Five minutes, and why it waits for a SECOND breached reading
 *
 * OD29 allows five minutes from crossing to cohort. Every signal is already a
 * five-minute rolling figure with a minimum sample, so one breached reading is
 * not noise of the "one 500 in ten requests" kind. A single slow minute can
 * still tip a p95, though, and a rollback closes registration for the whole
 * country. So it trips on the second CONSECUTIVE breached reading: about two
 * minutes after the crossing, well inside five. The streak lives in Redis. When
 * Redis is unreadable the guard trips on the FIRST breached reading, because a
 * guard that cannot remember must fail toward safety. (By then the only signal
 * it can still read is the notice queue, which is a database read.)
 *
 * ## Dry run
 *
 * `launch.rollback-dry-run` is a runtime flag, so it can be flipped from the
 * console without recreating a container (CLAUDE.md: a new env var needs a
 * recreate). While it is ON, a breach is logged and mailed as "would roll
 * back", once per streak, and nothing changes. Its default is OFF, which means
 * ENFORCE. `FEATURE_FLAGS_FORCE_OFF` therefore ALSO means enforce, and that is
 * the safe direction for a kill switch: the launch flags are forced off by the
 * same switch anyway.
 *
 * ## The notice queue alone mails; it does not roll back (OD41, amending OD29)
 *
 * The oldest-unhandled-notice signal stays on the verdict, on `/api/readyz`
 * and on its uptime alert. On its own it no longer closes the launch. Two
 * reasons, and either would be enough:
 *   - Its input is public. `POST /api/public/notices` needs no credential, so
 *     anyone who files a notice and waits out a quiet day can move it. A
 *     national rollback should not be reachable by one anonymous request.
 *   - Closing registration does not answer it. A stale queue means a person
 *     has not triaged it yet. That is a staffing problem, and the fix is a
 *     moderator opening the console, which the mail asks for.
 * So when the moderation queue is the ONLY breached trigger, the guard mails
 * staff once per streak (kind `moderation_backlog`) and changes nothing. When
 * it is breached together with delivery or the API error rate, those signals
 * are platform health, and the rollback proceeds as before. The two kinds count
 * on separate streaks, so a standing backlog never pre-arms a rollback.
 *
 * This was chosen over "count only notices with a snapshot" because a snapshot
 * says the capture ran, not that the notice is genuine, so filtering on it
 * leaves the signal exactly as reachable from outside.
 *
 * ## What it never does
 *
 * It never re-opens a launch, and it never touches `FEATURE_FLAGS_FORCE_OFF`.
 * Re-opening after a trip is a deliberate human act (owner ruling 2026-12-21).
 *
 * ## `attempts: 1`
 *
 * Retrying a run would re-read the same breach a minute later, which is what
 * the next scheduled run does anyway, and with the streak intact.
 */
import { isFeatureEnabled } from '@/lib/feature-flags';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import prisma from '@/lib/prisma';
import { getRedis } from '@/lib/redis';
import { evaluateSocialSlo, readSocialSlo, type SocialSloVerdict } from '@/lib/slo/social-slo';
import { readLaunchState, rollbackLaunch } from '@/app-layer/usecases/launch';
import { notifyLaunchRollback } from '@/app-layer/usecases/launch-notify';

import type { JobRunResult, LaunchRollbackGuardPayload } from './types';

export const DRY_RUN_FLAG = 'launch.rollback-dry-run';
export const STREAK_KEY = 'launch:rollback-guard:breach-streak:v1';
/**
 * The queue-only breach counts HERE, never on {@link STREAK_KEY}. On a shared
 * counter a standing backlog kept the streak above the trip point, so the first
 * bad delivery or error reading after it closed the launch with no second
 * reading, and an anonymous notice could remove that debounce.
 */
export const BACKLOG_STREAK_KEY = 'launch:rollback-guard:backlog-streak:v1';
/** Consecutive breached readings before a trip. */
export const TRIP_AFTER_READINGS = 2;
/** A streak survives a missed beat, not a missed hour. */
const STREAK_TTL_SECONDS = 180;

export type GuardOutcome =
    | 'closed'
    | 'healthy'
    | 'breach_pending'
    | 'would_roll_back'
    | 'backlog_alerted'
    | 'rolled_back';

/**
 * True when the moderation queue is the only breached trigger: the case that
 * mails instead of rolling back. See the module docblock.
 */
export function isQueueOnlyBreach(v: SocialSloVerdict): boolean {
    return v.breached.length > 0 && v.breached.every((b) => b === 'moderationQueue');
}

/** Bump the streak; `null` when Redis cannot count, which trips at once. */
async function bumpStreak(key: string): Promise<number | null> {
    try {
        const redis = getRedis();
        if (!redis) return null;
        const n = await redis.incr(key);
        await redis.expire(key, STREAK_TTL_SECONDS);
        return n;
    } catch {
        return null;
    }
}

async function clearStreaks(...keys: string[]): Promise<void> {
    try {
        await getRedis()?.del(...keys);
    } catch {
        // a stale streak expires on its own
    }
}

/** The figures a rollback is justified by. Aggregates only. */
export function evidenceOf(v: SocialSloVerdict): Record<string, unknown> {
    return {
        breached: v.breached,
        deliveryP95Ms: v.delivery.p95Ms,
        deliveryRealtimeP95Ms: v.delivery.realtimeP95Ms,
        deliveryPushP95Ms: v.delivery.pushP95Ms,
        deliverySamples: v.delivery.samples,
        oldestNoticeAgeMinutes: v.moderationQueue.oldestAgeMinutes,
        apiRequests: v.apiErrors.requests,
        apiErrors: v.apiErrors.errors,
        apiErrorRate: v.apiErrors.errorRate,
    };
}

/** How many reports wait for a decision; `null` when that could not be read. */
async function countWaitingNotices(): Promise<number | null> {
    try {
        return await prisma.contentReport.count({ where: { status: { in: ['RECEIVED', 'TRIAGED'] } } });
    } catch {
        // The mail goes out without the count rather than not at all.
        return null;
    }
}

/**
 * What the console shows beside the launch state: whether the guard would act
 * (dry run or enforce), how far into a breach streak it is, and the verdict it
 * would judge right now. Read-only: it neither counts a streak nor trips.
 */
export async function readLaunchGuardStatus(): Promise<{
    mode: 'dry_run' | 'enforce';
    streak: number | null;
    tripAfterReadings: number;
    verdict: SocialSloVerdict;
}> {
    let streak: number | null = null;
    try {
        const redis = getRedis();
        if (redis) {
            const raw = await redis.get(STREAK_KEY);
            streak = raw == null ? 0 : Number(raw);
        }
    } catch {
        streak = null;
    }
    return {
        mode: (await isFeatureEnabled(DRY_RUN_FLAG, null)) ? 'dry_run' : 'enforce',
        streak,
        tripAfterReadings: TRIP_AFTER_READINGS,
        verdict: evaluateSocialSlo(await readSocialSlo(getRedis(), prisma)),
    };
}

export async function evaluateLaunchGuard(): Promise<{
    outcome: GuardOutcome;
    verdict?: SocialSloVerdict;
    streak?: number | null;
}> {
    const launch = await readLaunchState();
    if (launch.state !== 'open') {
        await clearStreaks(STREAK_KEY, BACKLOG_STREAK_KEY);
        return { outcome: 'closed' };
    }

    const verdict = evaluateSocialSlo(await readSocialSlo(getRedis(), prisma));
    if (verdict.state !== 'breached') {
        await clearStreaks(STREAK_KEY, BACKLOG_STREAK_KEY);
        return { outcome: 'healthy', verdict };
    }

    const queueOnly = isQueueOnlyBreach(verdict);
    // A queue-only reading is healthy for the platform signals, so it ends
    // their streak: "consecutive" means consecutive PLATFORM breaches.
    if (queueOnly) await clearStreaks(STREAK_KEY);
    const streak = await bumpStreak(queueOnly ? BACKLOG_STREAK_KEY : STREAK_KEY);
    if (streak !== null && streak < TRIP_AFTER_READINGS) {
        logger.warn('launch-guard.breach_pending', {
            component: 'launch-guard',
            streak,
            ...evidenceOf(verdict),
        });
        return { outcome: 'breach_pending', verdict, streak };
    }

    const reason = verdict.breached.join(',');
    // Same once-per-streak rule as the dry run below: the first reading at the
    // trip point mails, and a sustained backlog is not mailed every minute.
    const firstAtTrip = streak === null || streak === TRIP_AFTER_READINGS;

    if (queueOnly) {
        if (firstAtTrip) {
            logger.warn('launch-guard.moderation_backlog', {
                component: 'launch-guard',
                reason,
                ...evidenceOf(verdict),
            });
            await notifyLaunchRollback({
                kind: 'moderation_backlog',
                reason,
                mode: launch.mode,
                evidence: { ...evidenceOf(verdict), waitingNotices: await countWaitingNotices() },
            });
        }
        return { outcome: 'backlog_alerted', verdict, streak };
    }

    if (await isFeatureEnabled(DRY_RUN_FLAG, null)) {
        // Once per streak: the first reading that reaches the trip point. The
        // streak keeps counting, so a sustained breach is not mailed every minute.
        // A streak that cannot be counted is mailed only once per run, which is all
        // a dry run can promise without Redis.
        if (firstAtTrip) {
            logger.warn('launch-guard.would_roll_back', {
                component: 'launch-guard',
                reason,
                ...evidenceOf(verdict),
            });
            await notifyLaunchRollback({ kind: 'dry_run', reason, mode: launch.mode, evidence: evidenceOf(verdict) });
        }
        return { outcome: 'would_roll_back', verdict, streak };
    }

    const result = await rollbackLaunch({
        reason,
        actor: 'launch-rollback-guard',
        evidence: evidenceOf(verdict),
    });
    await clearStreaks(STREAK_KEY, BACKLOG_STREAK_KEY);
    if (result.rolledBack) {
        await notifyLaunchRollback({
            kind: 'rolled_back',
            reason,
            mode: result.mode,
            evidence: evidenceOf(verdict),
        });
    }
    return { outcome: result.rolledBack ? 'rolled_back' : 'closed', verdict, streak };
}

export async function runLaunchRollbackGuard(
    _payload: LaunchRollbackGuardPayload = {},
): Promise<{ result: JobRunResult }> {
    return runJob('launch-rollback-guard', async () => {
        const startedAt = new Date();
        const { outcome, verdict, streak } = await evaluateLaunchGuard();
        const completedAt = new Date();
        return {
            result: {
                jobName: 'launch-rollback-guard',
                jobRunId: `lrg-${startedAt.getTime()}`,
                success: true,
                startedAt: startedAt.toISOString(),
                completedAt: completedAt.toISOString(),
                durationMs: completedAt.getTime() - startedAt.getTime(),
                itemsScanned: outcome === 'closed' ? 0 : 1,
                itemsActioned: outcome === 'rolled_back' ? 1 : 0,
                itemsSkipped: 0,
                details: {
                    outcome,
                    ...(streak !== undefined ? { streak } : {}),
                    ...(verdict ? evidenceOf(verdict) : {}),
                },
            } satisfies JobRunResult,
        };
    });
}
