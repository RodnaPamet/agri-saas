/* eslint-disable @typescript-eslint/no-explicit-any -- standard test-mock pattern. */

/**
 * Unit tests for getAutomationAnalytics (Automation Epic 9) — aggregation
 * correctness over a mixed success/failure execution set.
 */

const mockDb = {
    automationRule: { count: jest.fn(), findMany: jest.fn() },
    automationExecution: { findMany: jest.fn() },
} as any;

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));
jest.mock('@/app-layer/automation', () => ({
    assertCanReadAutomation: (ctx: any) => {
        if (!ctx.permissions.canRead) throw new Error('forbidden:read');
    },
}));

import { getAutomationAnalytics } from '@/app-layer/usecases/automation-analytics';
import { makeRequestContext } from '../helpers/make-context';

beforeEach(() => jest.clearAllMocks());

describe('getAutomationAnalytics', () => {
    it('aggregates counts, daily buckets, top rules, breaches, error rate', async () => {
        mockDb.automationRule.count
            .mockResolvedValueOnce(5) // totalRules
            .mockResolvedValueOnce(3); // enabledRules
        mockDb.automationRule.findMany.mockResolvedValue([
            { id: 'r1', name: 'Rule One' },
            { id: 'r2', name: 'Rule Two' },
        ]);
        /*
         * `slaBreachedAt`, not a message — #3295.
         *
         * This fixture carried `errorMessage: 'SLA window of 60m breached'`,
         * its own copy of the sentence `sla-monitor` writes. That is what
         * made the suite worthless about the thing it appeared to cover:
         * rewording the monitor's message would have taken `slaBreaches` to 0
         * for every farm while this stayed green, because the fixture held
         * the old wording rather than reading the producer's.
         */
        mockDb.automationExecution.findMany.mockResolvedValue([
            { ruleId: 'r1', status: 'SUCCEEDED', durationMs: 100, slaBreachedAt: null, createdAt: new Date('2026-06-01T10:00:00Z') },
            { ruleId: 'r1', status: 'FAILED', durationMs: 200, slaBreachedAt: new Date('2026-06-01T11:05:00Z'), createdAt: new Date('2026-06-01T11:00:00Z') },
            { ruleId: 'r2', status: 'SUCCEEDED', durationMs: 300, slaBreachedAt: null, createdAt: new Date('2026-06-02T09:00:00Z') },
        ]);

        const ctx = makeRequestContext('ADMIN');
        const out = await getAutomationAnalytics(ctx, 30);

        expect(out.totalRules).toBe(5);
        expect(out.enabledRules).toBe(3);
        expect(out.totalExecutions).toBe(3);
        // 2 distinct days
        expect(out.executions).toHaveLength(2);
        expect(out.executions[0].date).toBe('2026-06-01');
        expect(out.executions[0].succeeded + out.executions[0].failed).toBe(2);
        // top rules: r1 has 2 (1 ok), r2 has 1 (1 ok)
        expect(out.topRules[0].ruleId).toBe('r1');
        expect(out.topRules[0].count).toBe(2);
        expect(out.topRules[0].successRate).toBe(50);
        // 1 SLA breach (errorMessage contains 'SLA window')
        expect(out.slaBreaches).toBe(1);
        // avg duration (100+200+300)/3 = 200
        expect(out.avgDurationMs).toBe(200);
        // error rate 1/3 → 33%
        expect(out.errorRate).toBe(33);
    });

    it('rejects a caller without read', async () => {
        const ctx = makeRequestContext('READER', { permissions: { canRead: false } as any });
        await expect(getAutomationAnalytics(ctx)).rejects.toThrow('forbidden:read');
    });
});

describe('the daily series buckets on the FARM\'s day — #3296', () => {
    /*
     * The one instant that can tell the two policies apart.
     *
     * `2026-06-01T21:30:00Z` is 00:30 on 2026-06-02 in `Europe/Sofia`
     * (UTC+3 in summer). Under the old `toISOString().slice(0, 10)` it
     * bucketed as 2026-06-01; the farm that fired it saw 2 June.
     *
     * Between them, this case and the winter one below rule out all three
     * wrong rules: UTC slicing, a flat +2, and a flat +3. Each was tried as a
     * mutation, and the first draft of this pair caught only the first.
     *
     * Every other fixture in this file uses mid-morning timestamps, which
     * agree under BOTH rules — which is exactly why the suite could not
     * distinguish them and the defect went unnoticed. P8.3's note about
     * `chatDayKey` says the same thing about the chat timeline: the one test
     * that catches a rewrite needs an instant whose UTC day and Sofia day
     * differ.
     */
    it('an execution just after farm midnight lands on the NEW farm day', async () => {
        mockDb.automationRule.count.mockResolvedValue(1);
        mockDb.automationRule.findMany.mockResolvedValue([{ id: 'r1', name: 'Rule One' }]);
        mockDb.automationExecution.findMany.mockResolvedValue([
            {
                ruleId: 'r1',
                status: 'SUCCEEDED',
                durationMs: 100,
                slaBreachedAt: null,
                // 00:30 on the 2nd, Sofia (UTC+3 in summer). 21:30 on the
                // 1st, UTC — and the hour is chosen: only 21:00Z–22:00Z
                // separates +2 from +3, so a flat two-hour shift says the 1st
                // here and a flat three says the 2nd. This is also precisely
                // the window the issue describes, where a farm firing just
                // after its own midnight was charted on the previous day.
                createdAt: new Date('2026-06-01T21:30:00Z'),
            },
        ]);

        const out = await getAutomationAnalytics(makeRequestContext('ADMIN'), 30);

        expect(out.executions).toHaveLength(1);
        expect(out.executions[0].date).toBe('2026-06-02');
        // Spelled out, because this is the whole assertion: the UTC date is
        // the WRONG answer, and it is the one the old code gave.
        expect(out.executions[0].date).not.toBe('2026-06-01');
    });

    it('and WINTER is UTC+2, which rules out a hardcoded +3', async () => {
        /*
         * `21:30Z` on 1 December, and the hour is chosen rather than
         * convenient: Sofia is UTC+2 in winter, so this is 23:30 on the SAME
         * day (2026-12-01), while a fix that added a flat three hours would
         * say 00:30 on the 2nd.
         *
         * My first attempt used `23:30Z`, which is 01:30 on the 2nd under
         * +2 AND 02:30 on the 2nd under +3 — the same bucket either way. The
         * mutation found it: a hardcoded `+3 * 3600_000` passed all five
         * cases. Only the window between 21:00Z and 22:00Z separates the two
         * rules in winter, and `dayKeyInTz` asks `Intl`, which knows them.
         */
        mockDb.automationRule.count.mockResolvedValue(1);
        mockDb.automationRule.findMany.mockResolvedValue([{ id: 'r1', name: 'Rule One' }]);
        mockDb.automationExecution.findMany.mockResolvedValue([
            {
                ruleId: 'r1',
                status: 'SUCCEEDED',
                durationMs: 100,
                slaBreachedAt: null,
                createdAt: new Date('2026-12-01T21:30:00Z'),
            },
        ]);

        const out = await getAutomationAnalytics(makeRequestContext('ADMIN'), 30);

        expect(out.executions[0].date).toBe('2026-12-01');
        expect(out.executions[0].date).not.toBe('2026-12-02');
    });

    it('a MID-MORNING instant agrees under both rules — the control', async () => {
        // Without this, the two cases above are satisfied by a bucketing that
        // shifts every date forward by one. This one must NOT move.
        mockDb.automationRule.count.mockResolvedValue(1);
        mockDb.automationRule.findMany.mockResolvedValue([{ id: 'r1', name: 'Rule One' }]);
        mockDb.automationExecution.findMany.mockResolvedValue([
            {
                ruleId: 'r1',
                status: 'SUCCEEDED',
                durationMs: 100,
                slaBreachedAt: null,
                createdAt: new Date('2026-06-01T09:00:00Z'),
            },
        ]);

        const out = await getAutomationAnalytics(makeRequestContext('ADMIN'), 30);

        expect(out.executions[0].date).toBe('2026-06-01');
    });
});

