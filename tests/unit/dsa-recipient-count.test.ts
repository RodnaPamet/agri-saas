/**
 * DSA Art 24(3) recipient count (#3703): which months are recorded, and that a
 * month is never recorded SHORT.
 */
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/observability/job-runner', () => ({
    runJob: (_name: string, fn: () => unknown) => fn(),
}));
jest.mock('@/lib/observability/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn() } }));

import {
    completeClosedMonths,
    previousMonth,
    runDsaRecipientCount,
    sofiaMonthOf,
    sofiaMonthRange,
} from '@/app-layer/jobs/dsa-recipient-count';
import { getDsaRecipientSummary } from '@/app-layer/usecases/dsa-recipients';

describe('Sofia calendar months', () => {
    it('a late-evening UTC instant on the last day is already the next Sofia month', () => {
        // 2026-12-31 23:30 UTC is 2027-01-01 01:30 in Sofia (UTC+2).
        expect(sofiaMonthOf(new Date('2026-12-31T23:30:00Z'))).toBe('2027-01');
        expect(sofiaMonthOf(new Date('2026-12-31T21:30:00Z'))).toBe('2026-12');
    });

    it('a month starts at Sofia midnight, across both offsets', () => {
        expect(sofiaMonthRange('2026-12').start.toISOString()).toBe('2026-11-30T22:00:00.000Z');
        expect(sofiaMonthRange('2026-07').start.toISOString()).toBe('2026-06-30T21:00:00.000Z');
        expect(sofiaMonthRange('2026-12').end.toISOString()).toBe('2026-12-31T22:00:00.000Z');
    });

    it('previousMonth wraps the year', () => {
        expect(previousMonth('2027-01')).toBe('2026-12');
        expect(previousMonth('2026-11')).toBe('2026-10');
    });
});

describe('completeClosedMonths', () => {
    it('on 2026-12-21: November only — October predates UsageEvent, December is open', () => {
        expect(completeClosedMonths(new Date('2026-12-21T12:00:00Z'), 90)).toEqual(['2026-11']);
    });

    it('never offers a month before the first measurable one, even inside the window', () => {
        expect(completeClosedMonths(new Date('2026-12-21T12:00:00Z'), 400)).toEqual(['2026-11']);
    });

    it('on 2027-01-02: December is recorded, which is the month that must not age out', () => {
        expect(completeClosedMonths(new Date('2027-01-02T04:05:00Z'), 90)).toEqual(['2026-11', '2026-12']);
    });

    it('never includes the current month', () => {
        const now = new Date('2027-03-15T00:00:00Z');
        expect(completeClosedMonths(now, 90)).not.toContain(sofiaMonthOf(now));
    });
});

describe('runDsaRecipientCount', () => {
    function fakeDb(existing: string[], counts: Record<string, number>) {
        const created: { month: string; activeRecipients: number }[] = [];
        const db = {
            dsaMonthlyRecipients: {
                findMany: jest.fn().mockResolvedValue(existing.map((month) => ({ month }))),
                createMany: jest.fn(async ({ data }: { data: typeof created }) => {
                    created.push(...data);
                    return { count: data.length };
                }),
            },
            $queryRaw: jest.fn(async (_s: TemplateStringsArray, start: Date) => {
                return [{ n: BigInt(counts[sofiaMonthOf(start)] ?? 0) }];
            }),
        };
        return { db, created };
    }

    it('records only the missing complete months, with the counted figure', async () => {
        const { db, created } = fakeDb([], { '2026-11': 42 });
        const r = await runDsaRecipientCount({
            now: new Date('2026-12-21T12:00:00Z'),
            retentionDays: 90,
            db: db as never,
        });
        expect(created).toEqual([{ month: '2026-11', activeRecipients: 42 }]);
        expect(r.alreadyRecorded).toBe(0);
        expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    });

    it('writes nothing when every complete month already has a row', async () => {
        const { db, created } = fakeDb(['2026-11'], {});
        await runDsaRecipientCount({ now: new Date('2026-12-21T12:00:00Z'), retentionDays: 90, db: db as never });
        expect(created).toEqual([]);
        expect(db.$queryRaw).not.toHaveBeenCalled();
    });
});

describe('a month with no events is not measured', () => {
    it('writes no row and reports the month', async () => {
        const created: unknown[] = [];
        const db = {
            dsaMonthlyRecipients: {
                findMany: jest.fn().mockResolvedValue([]),
                createMany: jest.fn(async ({ data }: { data: unknown[] }) => { created.push(...data); return { count: 1 }; }),
            },
            $queryRaw: jest.fn().mockResolvedValue([{ n: BigInt(0) }]),
        };
        const r = await runDsaRecipientCount({ now: new Date('2026-12-21T12:00:00Z'), retentionDays: 90, db: db as never });
        expect(created).toEqual([]);
        expect(r.notMeasured).toEqual(['2026-11']);
    });
});

describe('getDsaRecipientSummary', () => {
    const rows = (n: number) =>
        Array.from({ length: n }, (_, i) => ({ month: `2026-${String(12 - i).padStart(2, '0')}`, activeRecipients: 10 + i }));

    it('gives no average until six months exist', async () => {
        const db = { dsaMonthlyRecipients: { findMany: jest.fn().mockResolvedValue(rows(5)) } };
        const s = await getDsaRecipientSummary(db as never);
        expect(s.average).toBeNull();
        expect(s.months).toHaveLength(5);
    });

    it('averages six months', async () => {
        const db = { dsaMonthlyRecipients: { findMany: jest.fn().mockResolvedValue(rows(6)) } };
        expect((await getDsaRecipientSummary(db as never)).average).toBe(13); // (10..15)/6 = 12.5 → 13
    });
});
