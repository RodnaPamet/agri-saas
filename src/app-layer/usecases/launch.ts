/**
 * The national launch and its return to cohort (P11.8, #1202, OD29).
 *
 * ## What "the launch" switches — owner ruling 2026-12-21
 *
 * Exactly two flags: `auth.open-registration`, which lets new accounts in
 * without an access key (#3463), and `social.referrals`, which goes from the
 * owner's cohort to everybody. Every other social flag was already on for
 * everyone and is deliberately NOT a launch key, because a rollback must never
 * take a feature away from people who already have it. {@link LAUNCH_KEYS} is
 * the list. The mechanism is generic over it, so adding a key is one line plus
 * a ruling.
 *
 * ## The snapshot is in the audit chain, not a table
 *
 * Opening a launch first appends `LAUNCH_OPENED` to the `launch` chain,
 * carrying every launch key's pre-launch `{ exists, enabled, cohorts }`. Then
 * it widens the flags. A rollback restores EXACTLY that snapshot and appends
 * `LAUNCH_ROLLED_BACK`. So "what was it before" is read from the same
 * tamper-evident record an auditor reads, and no schema had to ship a release
 * ahead.
 *
 * The order matters. Snapshot first, then widen: if the process dies in
 * between, the chain holds a snapshot of a state that never changed, and
 * restoring it is a no-op. Widening first and dying before the snapshot would
 * leave an open launch with nothing to roll back to.
 *
 * Every flag write goes through `upsertFeatureFlag`, so each change ALSO lands
 * in the `feature-flags` chain and invalidates the flag cache. There is no
 * second write path to a flag row.
 *
 * ## What it never touches
 *
 * `FEATURE_FLAGS_FORCE_OFF`. It is an environment variable and, by design,
 * unreachable from the API (CLAUDE.md, runtime feature flags). A rollback is
 * narrowing two rows, not a kill switch.
 *
 * ## Concurrency: one transition at a time
 *
 * Opening and rolling back each read the chain and then act on what they read,
 * so two of them interleaving acted on a stale read. The bad case was two
 * opens: both read "closed", and the second could snapshot flags the first had
 * ALREADY widened. Its `LAUNCH_OPENED` was then the latest entry, so a rollback
 * restored the widened state, and the launch could not be closed. A manual
 * rollback racing the guard also recorded two `LAUNCH_ROLLED_BACK` entries for
 * one closure.
 *
 * So every transition runs under {@link withLaunchLock}: a transaction-scoped
 * advisory lock on {@link LAUNCH_LOCK_KEY}, with the chain RE-READ after the
 * lock is held. The lock key is deliberately not `platform:launch`. That is the
 * chain appender's per-scope lock, and holding it here would deadlock the
 * append that runs on another connection.
 *
 * The writes inside run on the shared client, so a transition holds TWO pool
 * connections while it runs: the lock's and the write's. That is the #1191
 * shape, and it is acceptable only because the callers are the console and a
 * once-a-minute job. A burst of concurrent transitions near `PG_POOL_MAX` would
 * stall them, which is why the lock wait is bounded by the transaction timeout.
 *
 * ## An unreadable snapshot closes the launch keys
 *
 * A `LAUNCH_OPENED` whose details cannot be parsed has nothing to restore.
 * Restoring "nothing" and reporting `rolledBack: true` left the widened flags
 * ON while the chain said the launch was closed. A rollback in that state now
 * sets every launch key to `enabled: false` with no cohorts. This is the
 * fail-safe direction: it may take `social.referrals` from the owner's cohort,
 * which a person restores by hand, while leaving it open would keep
 * registration open nationally with no record saying so. The chain entry
 * carries `snapshotUnreadable: true` so the difference is visible.
 */
import { prisma } from '@/lib/prisma';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { upsertFeatureFlag } from '@/app-layer/usecases/feature-flag-admin';
import { logger } from '@/lib/observability/logger';
import { codedConflict } from '@/lib/errors/types';

/** Owner ruling 2026-12-21. The ONLY flags a launch widens and a rollback narrows. */
export const LAUNCH_KEYS = ['auth.open-registration', 'social.referrals'] as const;

/**
 * The throwaway key a REHEARSAL opens instead (P11.8's done criterion: the
 * rollback is rehearsed once in production). Gates nothing, so widening and
 * restoring it is invisible to every user, while exercising the same
 * snapshot, chain, restore and email path as the real launch.
 */
export const REHEARSAL_KEYS = ['launch.rehearsal'] as const;

export type LaunchMode = 'launch' | 'rehearsal';

export interface FlagSnapshot {
    key: string;
    /** False when no row existed: the restore leaves it OFF, which is what absence meant. */
    exists: boolean;
    enabled: boolean;
    cohorts: string[];
}

export interface LaunchOpenedDetails {
    mode: LaunchMode;
    snapshot: FlagSnapshot[];
    actor: string;
}

export type LaunchState =
    | { state: 'closed'; lastRolledBackAt: string | null }
    | { state: 'open'; mode: LaunchMode; openedAt: string; snapshot: FlagSnapshot[] };

function keysFor(mode: LaunchMode): readonly string[] {
    return mode === 'rehearsal' ? REHEARSAL_KEYS : LAUNCH_KEYS;
}

function isOpenedDetails(v: unknown): v is LaunchOpenedDetails {
    if (!v || typeof v !== 'object') return false;
    const d = v as Partial<LaunchOpenedDetails>;
    return (d.mode === 'launch' || d.mode === 'rehearsal') && Array.isArray(d.snapshot);
}

/** Advisory-lock key serialising launch transitions. See the module docblock. */
export const LAUNCH_LOCK_KEY = 'launch-console:transition';

/** Generous: a waiter queues behind one transition, not behind a sweep. */
const LAUNCH_LOCK_TX = { maxWait: 10_000, timeout: 60_000 } as const;

async function withLaunchLock<T>(fn: () => Promise<T>): Promise<T> {
    return prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(hashtext($1))`, LAUNCH_LOCK_KEY);
        return fn();
    }, LAUNCH_LOCK_TX);
}

/** The latest chain entry, read as state, plus whether its snapshot was readable. */
async function readLatest(): Promise<{ state: LaunchState; snapshotUnreadable: boolean }> {
    const latest = await prisma.platformAuditLog.findFirst({
        where: { scope: 'launch' },
        orderBy: { occurredAt: 'desc' },
        select: { action: true, occurredAt: true, detailsJson: true },
    });
    if (!latest || latest.action !== 'LAUNCH_OPENED') {
        return {
            state: {
                state: 'closed',
                lastRolledBackAt: latest ? latest.occurredAt.toISOString() : null,
            },
            snapshotUnreadable: false,
        };
    }
    if (!isOpenedDetails(latest.detailsJson)) {
        // A LAUNCH_OPENED with no readable snapshot cannot be restored. Reported
        // as open so the guard keeps trying and the operator sees it, rather
        // than as closed, which would hide a widened state. A rollback from
        // here closes the launch keys instead of restoring nothing.
        logger.error('launch.snapshot_unreadable', { component: 'launch' });
        return {
            state: { state: 'open', mode: 'launch', openedAt: latest.occurredAt.toISOString(), snapshot: [] },
            snapshotUnreadable: true,
        };
    }
    return {
        state: {
            state: 'open',
            mode: latest.detailsJson.mode,
            openedAt: latest.occurredAt.toISOString(),
            snapshot: latest.detailsJson.snapshot,
        },
        snapshotUnreadable: false,
    };
}

/** The launch's current state, read from the newest entry in the `launch` chain. */
export async function readLaunchState(): Promise<LaunchState> {
    return (await readLatest()).state;
}

/** Open the launch (or a rehearsal of it). Refuses when one is already open. */
export async function openLaunch(input: { mode: LaunchMode; actor: string }): Promise<LaunchState> {
    return withLaunchLock(() => openLaunchLocked(input));
}

async function openLaunchLocked(input: { mode: LaunchMode; actor: string }): Promise<LaunchState> {
    // Re-read under the lock: a read taken before it is the stale read the
    // lock exists to prevent.
    const current = await readLaunchState();
    if (current.state === 'open') {
        throw codedConflict(
            'LAUNCH_ALREADY_OPEN',
            'A launch is already open. Roll it back before opening another.',
        );
    }

    const keys = keysFor(input.mode);
    const rows = await prisma.featureFlag.findMany({
        where: { key: { in: [...keys] } },
        select: { key: true, enabled: true, cohorts: true },
        take: keys.length,
    });
    const byKey = new Map(rows.map((r) => [r.key, r]));
    const snapshot: FlagSnapshot[] = keys.map((key) => {
        const row = byKey.get(key);
        return row
            ? { key, exists: true, enabled: row.enabled, cohorts: [...row.cohorts] }
            : { key, exists: false, enabled: false, cohorts: [] };
    });

    // 1. The snapshot, BEFORE anything changes — see the module docblock.
    await appendPlatformAuditEntry({
        scope: 'launch',
        action: 'LAUNCH_OPENED',
        detailsJson: { mode: input.mode, snapshot, actor: input.actor } satisfies LaunchOpenedDetails,
    });

    // 2. Widen: on, for everybody.
    for (const key of keys) {
        await upsertFeatureFlag({ key, enabled: true, cohorts: [] });
    }

    logger.info('launch.opened', { component: 'launch', mode: input.mode, keys: [...keys] });
    return readLaunchState();
}

export interface RollbackInput {
    /** Why: `manual` from the console, or the breached signals from the guard. */
    reason: string;
    actor: string;
    /** Figures behind the decision, recorded verbatim in the chain. */
    evidence?: Record<string, unknown>;
}

export type RollbackResult =
    | { rolledBack: false; reason: 'not_open' }
    | { rolledBack: true; mode: LaunchMode; restored: FlagSnapshot[] };

/**
 * Return the launch to its pre-launch cohort by restoring the snapshot.
 * A no-op, not an error, when no launch is open — the guard calls this every
 * time it sees a breach, and a second call must be harmless.
 */
export async function rollbackLaunch(input: RollbackInput): Promise<RollbackResult> {
    return withLaunchLock(() => rollbackLaunchLocked(input));
}

/** Every launch key, off and uncohorted: what an unreadable snapshot restores. */
function closedLaunchKeys(): FlagSnapshot[] {
    return LAUNCH_KEYS.map((key) => ({ key, exists: true, enabled: false, cohorts: [] }));
}

async function rollbackLaunchLocked(input: RollbackInput): Promise<RollbackResult> {
    const { state: current, snapshotUnreadable } = await readLatest();
    if (current.state !== 'open') return { rolledBack: false, reason: 'not_open' };

    const restored = snapshotUnreadable ? closedLaunchKeys() : current.snapshot;
    for (const s of restored) {
        await upsertFeatureFlag({
            key: s.key,
            enabled: s.exists ? s.enabled : false,
            cohorts: s.exists ? s.cohorts : [],
        });
    }

    await appendPlatformAuditEntry({
        scope: 'launch',
        action: 'LAUNCH_ROLLED_BACK',
        detailsJson: {
            mode: current.mode,
            reason: input.reason,
            actor: input.actor,
            restored,
            ...(snapshotUnreadable ? { snapshotUnreadable: true } : {}),
            ...(input.evidence ? { evidence: input.evidence } : {}),
        },
    });

    logger.warn('launch.rolled_back', {
        component: 'launch',
        mode: current.mode,
        reason: input.reason,
        keys: restored.map((s) => s.key),
        snapshotUnreadable,
    });
    return { rolledBack: true, mode: current.mode, restored };
}
