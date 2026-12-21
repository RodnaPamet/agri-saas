/**
 * The launch usecase (P11.8): snapshot BEFORE widening, restore exactly the
 * snapshot, refuse a second open, and a rollback with nothing open is a no-op.
 *
 * The `launch` chain is simulated in memory so `readLaunchState` reads back
 * what `openLaunch` / `rollbackLaunch` wrote, in order.
 */
type Entry = { action: string; occurredAt: Date; detailsJson: unknown };
const chain: Entry[] = [];
const flags = new Map<string, { enabled: boolean; cohorts: string[] }>();
const events: string[] = [];

jest.mock('@/lib/prisma', () => ({
    prisma: {
        // The transition lock (P11.9). Its serialisation is proved against
        // Postgres in tests/integration/launch-transition-lock.test.ts.
        $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
            fn({ $executeRawUnsafe: jest.fn(async () => 0) }),
        ),
        platformAuditLog: {
            findFirst: jest.fn(async () => {
                const e = chain[chain.length - 1];
                return e ? { ...e } : null;
            }),
        },
        featureFlag: {
            findMany: jest.fn(async ({ where }: { where: { key: { in: string[] } } }) =>
                where.key.in.filter((k) => flags.has(k)).map((k) => ({ key: k, ...flags.get(k)! })),
            ),
        },
    },
}));
jest.mock('@/lib/audit/platform-audit-writer', () => ({
    appendPlatformAuditEntry: jest.fn(async (e: { scope: string; action: string; detailsJson: unknown }) => {
        events.push(`audit:${e.action}`);
        chain.push({ action: e.action, occurredAt: new Date(Date.now() + chain.length), detailsJson: e.detailsJson });
        return { id: `a${chain.length}` };
    }),
}));
jest.mock('@/app-layer/usecases/feature-flag-admin', () => ({
    upsertFeatureFlag: jest.fn(async (f: { key: string; enabled: boolean; cohorts: string[] }) => {
        events.push(`flag:${f.key}:${f.enabled}:${f.cohorts.join('|')}`);
        flags.set(f.key, { enabled: f.enabled, cohorts: f.cohorts });
        return f;
    }),
}));

import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import {
    LAUNCH_KEYS,
    REHEARSAL_KEYS,
    openLaunch,
    readLaunchState,
    rollbackLaunch,
} from '@/app-layer/usecases/launch';

beforeEach(() => {
    jest.clearAllMocks();
    chain.length = 0;
    events.length = 0;
    flags.clear();
    // Production as measured by the parent session, 2026-12-21.
    flags.set('social.referrals', { enabled: true, cohorts: ['referrals-owner'] });
    flags.set('social.channels', { enabled: true, cohorts: [] });
});

it('the launch keys are the owner\'s ruling, and nothing else', () => {
    expect([...LAUNCH_KEYS]).toEqual(['auth.open-registration', 'social.referrals']);
    expect([...REHEARSAL_KEYS]).toEqual(['launch.rehearsal']);
});

it('opens: snapshot appended FIRST, then each key on for everybody', async () => {
    const state = await openLaunch({ mode: 'launch', actor: 'platform-key:current' });
    expect(events[0]).toBe('audit:LAUNCH_OPENED');
    expect(events.slice(1)).toEqual([
        'flag:auth.open-registration:true:',
        'flag:social.referrals:true:',
    ]);
    expect(state).toMatchObject({ state: 'open', mode: 'launch' });
    if (state.state !== 'open') throw new Error('unreachable');
    expect(state.snapshot).toEqual([
        { key: 'auth.open-registration', exists: false, enabled: false, cohorts: [] },
        { key: 'social.referrals', exists: true, enabled: true, cohorts: ['referrals-owner'] },
    ]);
    // An already-public flag is not a launch key and is not touched.
    expect(events.some((e) => e.includes('social.channels'))).toBe(false);
});

it('rolls back to EXACTLY the snapshot, and records why', async () => {
    await openLaunch({ mode: 'launch', actor: 'platform-key:current' });
    events.length = 0;
    const res = await rollbackLaunch({ reason: 'delivery', actor: 'launch-rollback-guard', evidence: { p: 1 } });
    expect(res).toMatchObject({ rolledBack: true, mode: 'launch' });
    expect(flags.get('auth.open-registration')).toEqual({ enabled: false, cohorts: [] });
    expect(flags.get('social.referrals')).toEqual({ enabled: true, cohorts: ['referrals-owner'] });
    expect(flags.get('social.channels')).toEqual({ enabled: true, cohorts: [] });
    expect(events[events.length - 1]).toBe('audit:LAUNCH_ROLLED_BACK');
    expect(chain[chain.length - 1].detailsJson).toMatchObject({
        reason: 'delivery',
        actor: 'launch-rollback-guard',
        evidence: { p: 1 },
    });
    expect(await readLaunchState()).toMatchObject({ state: 'closed' });
});

it('refuses a second open while one is open, and writes nothing', async () => {
    await openLaunch({ mode: 'rehearsal', actor: 'a' });
    const before = chain.length;
    await expect(openLaunch({ mode: 'launch', actor: 'a' })).rejects.toMatchObject({ code: 'LAUNCH_ALREADY_OPEN' });
    expect(chain.length).toBe(before);
    expect(flags.has('auth.open-registration')).toBe(false);
});

it('a rollback with nothing open is a no-op, not an error', async () => {
    expect(await rollbackLaunch({ reason: 'x', actor: 'a' })).toEqual({ rolledBack: false, reason: 'not_open' });
    expect(appendPlatformAuditEntry).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'LAUNCH_ROLLED_BACK' }));
});

it('a rehearsal touches ONLY the throwaway key', async () => {
    await openLaunch({ mode: 'rehearsal', actor: 'a' });
    expect(flags.get('launch.rehearsal')).toEqual({ enabled: true, cohorts: [] });
    expect(flags.has('auth.open-registration')).toBe(false);
    expect(flags.get('social.referrals')).toEqual({ enabled: true, cohorts: ['referrals-owner'] });
    await rollbackLaunch({ reason: 'rehearsal', actor: 'a' });
    expect(flags.get('launch.rehearsal')).toEqual({ enabled: false, cohorts: [] });
});

it('re-opening after a rollback is allowed (manual by design)', async () => {
    await openLaunch({ mode: 'launch', actor: 'a' });
    await rollbackLaunch({ reason: 'x', actor: 'a' });
    await expect(openLaunch({ mode: 'launch', actor: 'a' })).resolves.toMatchObject({ state: 'open' });
});
