/**
 * DSA trust & safety retention (#3676): six calendar years, and a record goes
 * only when everything about it is past the window.
 *
 * An in-memory double that evaluates the `where` shapes the sweep uses, so the
 * assertions are about WHICH rows survive rather than which calls were made.
 */
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/observability/job-runner', () => ({
    runJob: (_name: string, fn: () => unknown) => fn(),
}));
jest.mock('@/lib/observability/logger', () => ({ logger: { info: jest.fn() } }));

import { dsaRetentionCutoff, runDsaRecordRetention } from '@/app-layer/jobs/dsa-record-retention';

type Row = { id: string; createdAt: Date; actionId?: string; reportId?: string | null };
type Where = Record<string, unknown>;

function matches(row: Row, where: Where): boolean {
    return Object.entries(where).every(([key, cond]) => {
        const v = (row as Record<string, unknown>)[key];
        if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
            const c = cond as { lt?: Date; gte?: Date; in?: unknown[] };
            if (c.lt && !((v as Date) < c.lt)) return false;
            if (c.gte && !((v as Date) >= c.gte)) return false;
            if (c.in && !c.in.includes(v)) return false;
            return true;
        }
        return v === cond;
    });
}

function table(rows: Row[]) {
    return {
        rows,
        findMany: jest.fn(async ({ where, take, skip = 0 }: { where: Where; take: number; skip?: number }) =>
            rows
                .filter((r) => matches(r, where))
                .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
                .slice(skip, skip + take)),
        count: jest.fn(async ({ where }: { where: Where }) => rows.filter((r) => matches(r, where)).length),
        deleteMany: jest.fn(async ({ where }: { where: Where }) => {
            const before = rows.length;
            for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!, where)) rows.splice(i, 1);
            return { count: before - rows.length };
        }),
    };
}

const NOW = new Date('2033-06-01T00:00:00Z');
const OLD = new Date('2027-01-01T00:00:00Z'); // past six years
const YOUNG = new Date('2028-01-01T00:00:00Z'); // inside

function world() {
    const db = {
        contentReport: table([
            { id: 'r-old', createdAt: OLD },
            { id: 'r-old-held', createdAt: OLD },
            { id: 'r-young', createdAt: YOUNG },
        ]),
        reportSnapshot: table([
            { id: 's1', createdAt: OLD, reportId: 'r-old' },
            { id: 's2', createdAt: OLD, reportId: 'r-old-held' },
        ]),
        noticeScore: table([{ id: 'n1', createdAt: OLD, reportId: 'r-old' }]),
        moderationAction: table([
            { id: 'a-old', createdAt: OLD, reportId: 'r-old' },
            { id: 'a-held', createdAt: OLD, reportId: 'r-old-held' },
            { id: 'a-young', createdAt: YOUNG, reportId: null },
        ]),
        statementOfReasons: table([
            { id: 'st-old', createdAt: OLD, actionId: 'a-old' },
            // Queued later than its action: young, so it holds `a-held`, which
            // holds `r-old-held`.
            { id: 'st-young', createdAt: YOUNG, actionId: 'a-held' },
        ]),
        $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    return db;
}
const ids = (t: { rows: Row[] }) => t.rows.map((r) => r.id).sort();

describe('dsaRetentionCutoff', () => {
    it('is six CALENDAR years', () => {
        expect(dsaRetentionCutoff(new Date('2032-12-22T10:00:00Z')).toISOString()).toBe('2026-12-22T10:00:00.000Z');
    });
});

describe('runDsaRecordRetention', () => {
    it('deletes a whole old record and keeps one a young statement still holds', async () => {
        const db = world();
        const r = await runDsaRecordRetention({ now: NOW, db: db as never });

        expect(ids(db.moderationAction)).toEqual(['a-held', 'a-young']);
        expect(ids(db.statementOfReasons)).toEqual(['st-young']);
        expect(ids(db.contentReport)).toEqual(['r-old-held', 'r-young']);
        expect(ids(db.reportSnapshot)).toEqual(['s2']);
        expect(ids(db.noticeScore)).toEqual([]);
        expect(r).toMatchObject({ actions: 1, statements: 1, reports: 1, snapshots: 1, scores: 1, dryRun: false });
    });

    it('a dry run counts the same and deletes nothing', async () => {
        const db = world();
        const r = await runDsaRecordRetention({ now: NOW, db: db as never, dryRun: true });
        expect(r).toMatchObject({ actions: 1, statements: 1, reports: 1, snapshots: 1, scores: 1, dryRun: true });
        expect(db.contentReport.rows).toHaveLength(3);
        expect(db.moderationAction.rows).toHaveLength(3);
    });

    it('a record exactly at the boundary is kept', async () => {
        const db = world();
        const cutoff = dsaRetentionCutoff(NOW);
        db.contentReport.rows.push({ id: 'r-edge', createdAt: cutoff });
        await runDsaRecordRetention({ now: NOW, db: db as never });
        expect(ids(db.contentReport)).toContain('r-edge');
    });

    it('deletes nothing inside the window', async () => {
        const db = world();
        await runDsaRecordRetention({ now: new Date('2030-01-01T00:00:00Z'), db: db as never });
        expect(db.contentReport.rows).toHaveLength(3);
        expect(db.statementOfReasons.rows).toHaveLength(2);
    });
});
