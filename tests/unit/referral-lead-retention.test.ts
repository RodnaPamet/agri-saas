/**
 * Referral-lead retention sweep (#3653; owner, 2026-12-21: 180 days from the
 * request, contacted or not).
 *
 * The privacy notice states the period from `REFERRAL_LEAD_RETENTION_DAYS`,
 * so this is the test that keeps that sentence true: the sweep deletes exactly
 * the rows past the window, measured from creation, and nothing newer.
 *
 * The DB is injected, so these assert the sweep's decisions without Postgres.
 */
import {
    runReferralLeadRetentionSweep,
    REFERRAL_LEAD_RETENTION_DAYS,
} from '@/app-layer/jobs/referral-lead-retention';
import { blankNonCode } from '../helpers/blank-non-code';

type Call = { op: string; args: unknown };

function fakeDb(deleted = 4) {
    const calls: Call[] = [];
    return {
        calls,
        db: {
            referralLead: {
                deleteMany: (args: unknown) => {
                    calls.push({ op: 'deleteMany', args });
                    return Promise.resolve({ count: deleted });
                },
                count: (args: unknown) => {
                    calls.push({ op: 'count', args });
                    return Promise.resolve(9);
                },
            },
        } as never,
    };
}

describe('referral-lead retention sweep', () => {
    const now = new Date('2026-12-21T03:50:00Z');

    it('keeps the window the owner chose: 180 days', () => {
        expect(REFERRAL_LEAD_RETENTION_DAYS).toBe(180);
    });

    it('deletes leads created before the window, measured from creation', async () => {
        const { db, calls } = fakeDb();
        const result = await runReferralLeadRetentionSweep({ now, db });

        expect(result).toEqual({ deleted: 4, dryRun: false });
        const del = calls.find((c) => c.op === 'deleteMany')!.args as {
            where: { createdAt: { lt: Date } };
        };
        expect(del.where.createdAt.lt).toEqual(
            new Date(now.getTime() - REFERRAL_LEAD_RETENTION_DAYS * 86_400_000),
        );
        // `lt`, not `lte`: a lead exactly at the boundary is still inside the
        // window the notice promises, and the where clause names nothing else.
        expect(Object.keys(del.where)).toEqual(['createdAt']);
        expect(Object.keys(del.where.createdAt)).toEqual(['lt']);
    });

    it('dry run counts without writing', async () => {
        const { db, calls } = fakeDb();
        const result = await runReferralLeadRetentionSweep({ now, db, dryRun: true });
        expect(result).toEqual({ deleted: 9, dryRun: true });
        expect(calls.map((c) => c.op)).toEqual(['count']);
    });

    it('is scheduled, has an executor, and the notice renders the period from the constant', () => {
        // A sweep nobody runs, or a notice that types the number, would let
        // the notice and the deletion drift apart.
        const fs = require('node:fs') as typeof import('node:fs');
        const path = require('node:path') as typeof import('node:path');
        const root = path.resolve(__dirname, '../..');
        const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
        // Comments blanked: a docblock naming the job must not read as the
        // job being scheduled (#1774). Strings stay, because the job name and
        // the catalogue key ARE string literals.
        const code = (p: string) => blankNonCode(read(p));

        expect(code('src/app-layer/jobs/schedules.ts')).toMatch(/name: 'referral-lead-retention'/);
        expect(code('src/app-layer/jobs/executor-registry.ts')).toMatch(
            /executorRegistry\.register\('referral-lead-retention'/,
        );
        const page = code('src/app/privacy/page.tsx');
        expect(page).toMatch(/t\('keepReferral', \{ days: REFERRAL_LEAD_RETENTION_DAYS \}\)/);
        for (const loc of ['bg', 'en']) {
            const notice = JSON.parse(read(`messages/${loc}/app.json`)).privacy.keepReferral as string;
            expect(notice).toContain('{days}');
            expect(notice).not.toMatch(/\b180\b/);
        }
    });
});
