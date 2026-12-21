/**
 * Launch transitions are serialised, and an unreadable snapshot fails safe
 * (P11.9).
 *
 * Runs the real usecase against Postgres: the chain, the flag rows and the
 * advisory lock are all real, so "two concurrent opens record one launch" is
 * a property of the database rather than of a mock that cannot interleave.
 *
 * Every case uses REHEARSAL mode where it can, so it touches only the
 * throwaway key. The unreadable-snapshot case must touch the real launch keys,
 * and restores whatever rows it found afterwards.
 */
import { prisma } from '@/lib/prisma';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { upsertFeatureFlag } from '@/app-layer/usecases/feature-flag-admin';
import {
    LAUNCH_KEYS,
    openLaunch,
    readLaunchState,
    rollbackLaunch,
} from '@/app-layer/usecases/launch';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

async function entriesSince(since: Date, action: 'LAUNCH_OPENED' | 'LAUNCH_ROLLED_BACK'): Promise<number> {
    return prisma.platformAuditLog.count({
        where: { scope: 'launch', action, occurredAt: { gte: since } },
    });
}

/** Leave the chain closed, whatever an earlier run left behind. */
async function ensureClosed(): Promise<void> {
    await rollbackLaunch({ reason: 'test-setup', actor: 'launch-transition-lock.test' });
}

describeFn('launch transitions (P11.9)', () => {
    beforeAll(async () => {
        // Warm the pool, so the concurrent calls below genuinely overlap rather
        // than queueing behind connection setup one at a time.
        await Promise.all(Array.from({ length: 8 }, () => prisma.$queryRawUnsafe('SELECT 1')));
    });

    beforeEach(ensureClosed);
    afterAll(ensureClosed);

    it('four concurrent opens record exactly ONE launch, and the rest are refused', async () => {
        const since = new Date(Date.now() - 1);
        const results = await Promise.allSettled(
            Array.from({ length: 4 }, () => openLaunch({ mode: 'rehearsal', actor: 'test' })),
        );

        const opened = results.filter((r) => r.status === 'fulfilled');
        const refused = results.filter((r) => r.status === 'rejected');
        expect(opened).toHaveLength(1);
        expect(refused).toHaveLength(3);
        for (const r of refused) {
            expect((r as PromiseRejectedResult).reason).toMatchObject({ code: 'LAUNCH_ALREADY_OPEN' });
        }
        expect(await entriesSince(since, 'LAUNCH_OPENED')).toBe(1);

        // The ONE snapshot is the pre-launch state, so a rollback closes it.
        const state = await readLaunchState();
        expect(state.state).toBe('open');
        if (state.state === 'open') {
            expect(state.snapshot).toEqual([expect.objectContaining({ key: 'launch.rehearsal', enabled: false })]);
        }
        await rollbackLaunch({ reason: 'test', actor: 'test' });
        const flag = await prisma.featureFlag.findUnique({ where: { key: 'launch.rehearsal' } });
        expect(flag?.enabled ?? false).toBe(false);
    });

    it('four concurrent rollbacks record exactly ONE closure', async () => {
        await openLaunch({ mode: 'rehearsal', actor: 'test' });
        const since = new Date(Date.now() - 1);

        const results = await Promise.all(
            Array.from({ length: 4 }, () => rollbackLaunch({ reason: 'test', actor: 'test' })),
        );

        expect(results.filter((r) => r.rolledBack)).toHaveLength(1);
        expect(results.filter((r) => !r.rolledBack)).toHaveLength(3);
        expect(await entriesSince(since, 'LAUNCH_ROLLED_BACK')).toBe(1);
    });

    describe('an unreadable snapshot', () => {
        let before: Array<{ key: string; enabled: boolean; cohorts: string[] } | null>;

        beforeEach(async () => {
            before = await Promise.all(
                LAUNCH_KEYS.map((key) =>
                    prisma.featureFlag.findUnique({ where: { key }, select: { key: true, enabled: true, cohorts: true } }),
                ),
            );
        });

        afterEach(async () => {
            for (const [i, key] of LAUNCH_KEYS.entries()) {
                const row = before[i];
                if (row) await upsertFeatureFlag({ key, enabled: row.enabled, cohorts: row.cohorts });
                else await prisma.featureFlag.deleteMany({ where: { key } });
            }
        });

        it('closes every launch key instead of restoring nothing', async () => {
            // The widened state a real launch leaves behind…
            for (const key of LAUNCH_KEYS) await upsertFeatureFlag({ key, enabled: true, cohorts: [] });
            // …under a LAUNCH_OPENED whose snapshot cannot be parsed.
            await appendPlatformAuditEntry({
                scope: 'launch',
                action: 'LAUNCH_OPENED',
                detailsJson: { note: 'no snapshot here' },
            });
            expect((await readLaunchState()).state).toBe('open');

            const result = await rollbackLaunch({ reason: 'test', actor: 'test' });

            expect(result.rolledBack).toBe(true);
            if (result.rolledBack) {
                expect(result.restored.map((r) => r.key).sort()).toEqual([...LAUNCH_KEYS].sort());
            }
            const rows = await prisma.featureFlag.findMany({
                where: { key: { in: [...LAUNCH_KEYS] } },
                select: { key: true, enabled: true, cohorts: true },
            });
            expect(rows).toHaveLength(LAUNCH_KEYS.length);
            for (const r of rows) {
                expect(r.enabled).toBe(false);
                expect(r.cohorts).toEqual([]);
            }

            const entry = await prisma.platformAuditLog.findFirst({
                where: { scope: 'launch' },
                orderBy: { occurredAt: 'desc' },
                select: { action: true, detailsJson: true },
            });
            expect(entry?.action).toBe('LAUNCH_ROLLED_BACK');
            expect(entry?.detailsJson).toMatchObject({ snapshotUnreadable: true });
            expect((await readLaunchState()).state).toBe('closed');
        });
    });
});
