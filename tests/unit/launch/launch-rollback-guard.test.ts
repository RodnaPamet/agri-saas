/**
 * The rollback guard job (P11.8). Driven with a real counting Redis
 * (ioredis-mock) and a scripted SLO verdict, so the streak, the dry run and
 * the enforce path are executed rather than read.
 */
import RedisMock from 'ioredis-mock';

let redis: InstanceType<typeof RedisMock> | null;
jest.mock('@/lib/redis', () => ({ getRedis: () => redis }));
const mockCount = jest.fn(async (_args: unknown) => 3);
jest.mock('@/lib/prisma', () => {
    const prisma = { contentReport: { count: (a: unknown) => mockCount(a) } };
    return { __esModule: true, default: prisma, prisma };
});

const flagOn = new Set<string>();
jest.mock('@/lib/feature-flags', () => ({
    isFeatureEnabled: jest.fn(async (k: string) => flagOn.has(k)),
}));

let verdictState: 'ok' | 'breached' | 'unknown' = 'ok';
let breachedSignals: string[] = ['delivery'];
jest.mock('@/lib/slo/social-slo', () => ({
    readSocialSlo: jest.fn(async () => ({})),
    evaluateSocialSlo: jest.fn(() => ({
        state: verdictState,
        breached: verdictState === 'breached' ? breachedSignals : [],
        delivery: { state: verdictState, p95Ms: 3100, samples: 40, realtimeP95Ms: 3100, pushP95Ms: null },
        moderationQueue: { state: 'empty', oldestAgeMinutes: null },
        apiErrors: { state: 'ok', requests: 400, errors: 0, errorRate: 0 },
        redisMemory: { state: 'ok', usedRatio: 0.1 },
    })),
}));

let launchOpen = true;
const rollbackLaunch = jest.fn(async () => {
    const was = launchOpen;
    launchOpen = false;
    return was ? { rolledBack: true, mode: 'launch', restored: [] } : { rolledBack: false, reason: 'not_open' };
});
jest.mock('@/app-layer/usecases/launch', () => ({
    readLaunchState: jest.fn(async () =>
        launchOpen ? { state: 'open', mode: 'launch', openedAt: 'x', snapshot: [] } : { state: 'closed', lastRolledBackAt: null },
    ),
    rollbackLaunch: (...a: unknown[]) => rollbackLaunch(...(a as [])),
}));
const notify = jest.fn(async () => ({ sent: 1 }));
jest.mock('@/app-layer/usecases/launch-notify', () => ({
    notifyLaunchRollback: (...a: unknown[]) => notify(...(a as [])),
}));

import {
    DRY_RUN_FLAG,
    STREAK_KEY,
    TRIP_AFTER_READINGS,
    evaluateLaunchGuard,
    readLaunchGuardStatus,
} from '@/app-layer/jobs/launch-rollback-guard';

beforeEach(async () => {
    jest.clearAllMocks();
    redis = new RedisMock();
    await redis.flushall();
    flagOn.clear();
    verdictState = 'ok';
    breachedSignals = ['delivery'];
    launchOpen = true;
});

it('trips on the second consecutive breached reading, not the first', async () => {
    expect(TRIP_AFTER_READINGS).toBe(2);
    verdictState = 'breached';
    expect((await evaluateLaunchGuard()).outcome).toBe('breach_pending');
    expect(rollbackLaunch).not.toHaveBeenCalled();
    expect((await evaluateLaunchGuard()).outcome).toBe('rolled_back');
    expect(rollbackLaunch).toHaveBeenCalledTimes(1);
    expect(rollbackLaunch).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'delivery', actor: 'launch-rollback-guard' }),
    );
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'rolled_back', reason: 'delivery' }));
    expect(await redis!.get(STREAK_KEY)).toBeNull();
});

it('a healthy reading in between resets the streak', async () => {
    verdictState = 'breached';
    await evaluateLaunchGuard();
    verdictState = 'ok';
    expect((await evaluateLaunchGuard()).outcome).toBe('healthy');
    verdictState = 'breached';
    expect((await evaluateLaunchGuard()).outcome).toBe('breach_pending');
    expect(rollbackLaunch).not.toHaveBeenCalled();
});

it('an UNKNOWN verdict never trips — it is not a breach', async () => {
    verdictState = 'unknown';
    for (let i = 0; i < 4; i++) expect((await evaluateLaunchGuard()).outcome).toBe('healthy');
    expect(rollbackLaunch).not.toHaveBeenCalled();
});

it('without Redis it trips on the FIRST breached reading', async () => {
    redis = null;
    verdictState = 'breached';
    expect((await evaluateLaunchGuard()).outcome).toBe('rolled_back');
});

it('closed: reads nothing, trips nothing, clears a stale streak', async () => {
    launchOpen = false;
    await redis!.set(STREAK_KEY, '1');
    verdictState = 'breached';
    expect((await evaluateLaunchGuard()).outcome).toBe('closed');
    expect(rollbackLaunch).not.toHaveBeenCalled();
    expect(await redis!.get(STREAK_KEY)).toBeNull();
});

describe('dry run', () => {
    beforeEach(() => flagOn.add(DRY_RUN_FLAG));

    it('changes nothing, and mails ONCE per streak', async () => {
        verdictState = 'breached';
        const outcomes = [];
        for (let i = 0; i < 5; i++) outcomes.push((await evaluateLaunchGuard()).outcome);
        expect(outcomes).toEqual(['breach_pending', 'would_roll_back', 'would_roll_back', 'would_roll_back', 'would_roll_back']);
        expect(rollbackLaunch).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'dry_run' }));
    });
});

it('the console status is read-only and reports the mode', async () => {
    await redis!.set(STREAK_KEY, '1');
    const s = await readLaunchGuardStatus();
    expect(s).toMatchObject({ mode: 'enforce', streak: 1, tripAfterReadings: 2 });
    flagOn.add(DRY_RUN_FLAG);
    expect((await readLaunchGuardStatus()).mode).toBe('dry_run');
    expect(await redis!.get(STREAK_KEY)).toBe('1');
    redis = null;
    expect((await readLaunchGuardStatus()).streak).toBeNull();
    expect(rollbackLaunch).not.toHaveBeenCalled();
});

describe('the notice queue alone mails and never rolls back (P11.9)', () => {
    it('a queue-only breach mails staff ONCE per streak and leaves the launch open', async () => {
        verdictState = 'breached';
        breachedSignals = ['moderationQueue'];
        expect((await evaluateLaunchGuard()).outcome).toBe('breach_pending');
        expect((await evaluateLaunchGuard()).outcome).toBe('backlog_alerted');
        expect((await evaluateLaunchGuard()).outcome).toBe('backlog_alerted');
        expect(rollbackLaunch).not.toHaveBeenCalled();
        expect(launchOpen).toBe(true);
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(
            expect.objectContaining({
                kind: 'moderation_backlog',
                reason: 'moderationQueue',
                evidence: expect.objectContaining({ waitingNotices: 3 }),
            }),
        );
        // The same two states the age is measured over: undecided reports only.
        expect(mockCount).toHaveBeenCalledWith({ where: { status: { in: ['RECEIVED', 'TRIAGED'] } } });
    });

    it('a count that cannot be read does not stop the mail', async () => {
        mockCount.mockRejectedValueOnce(new Error('db'));
        verdictState = 'breached';
        breachedSignals = ['moderationQueue'];
        await evaluateLaunchGuard();
        expect((await evaluateLaunchGuard()).outcome).toBe('backlog_alerted');
        expect(notify).toHaveBeenCalledWith(
            expect.objectContaining({ evidence: expect.objectContaining({ waitingNotices: null }) }),
        );
    });

    it('a standing backlog does not pre-arm the guard: a platform breach still needs two readings', async () => {
        verdictState = 'breached';
        breachedSignals = ['moderationQueue'];
        for (let i = 0; i < 3; i++) await evaluateLaunchGuard();
        breachedSignals = ['delivery', 'moderationQueue'];
        expect((await evaluateLaunchGuard()).outcome).toBe('breach_pending');
        expect(rollbackLaunch).not.toHaveBeenCalled();
        // One blip, then back to the backlog: not consecutive, and not re-mailed.
        breachedSignals = ['moderationQueue'];
        expect((await evaluateLaunchGuard()).outcome).toBe('backlog_alerted');
        expect(notify).toHaveBeenCalledTimes(1);
        breachedSignals = ['delivery', 'moderationQueue'];
        expect((await evaluateLaunchGuard()).outcome).toBe('breach_pending');
        expect((await evaluateLaunchGuard()).outcome).toBe('rolled_back');
        expect(rollbackLaunch).toHaveBeenCalledTimes(1);
    });

    it('without Redis a queue-only breach still does not roll back', async () => {
        redis = null;
        verdictState = 'breached';
        breachedSignals = ['moderationQueue'];
        expect((await evaluateLaunchGuard()).outcome).toBe('backlog_alerted');
        expect(rollbackLaunch).not.toHaveBeenCalled();
    });

    it('the queue together with a platform signal still rolls back', async () => {
        verdictState = 'breached';
        breachedSignals = ['delivery', 'moderationQueue'];
        await evaluateLaunchGuard();
        expect((await evaluateLaunchGuard()).outcome).toBe('rolled_back');
        expect(rollbackLaunch).toHaveBeenCalledWith(
            expect.objectContaining({ reason: 'delivery,moderationQueue' }),
        );
    });

    it('the dry run does not swallow the backlog mail', async () => {
        flagOn.add(DRY_RUN_FLAG);
        verdictState = 'breached';
        breachedSignals = ['moderationQueue'];
        await evaluateLaunchGuard();
        expect((await evaluateLaunchGuard()).outcome).toBe('backlog_alerted');
        expect(notify).toHaveBeenCalledWith(expect.objectContaining({ kind: 'moderation_backlog' }));
    });
});
