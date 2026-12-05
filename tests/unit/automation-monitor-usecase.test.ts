/* eslint-disable @typescript-eslint/no-explicit-any -- standard test-mock pattern. */

/**
 * Unit tests for the live-monitor usecases (Automation Epic 10):
 * listLiveExecutions, cancelExecution, dryRunRule.
 */

const mockDb = {
    automationExecution: { findMany: jest.fn() },
} as any;

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));

jest.mock('@/app-layer/automation', () => ({
    AutomationRuleRepository: { getById: jest.fn() },
    AutomationExecutionRepository: {
        getById: jest.fn(),
        recordCompletion: jest.fn(),
        listForRule: jest.fn(),
        listForRulePaginated: jest.fn(),
    },
    assertCanReadAutomationHistory: (ctx: any) => {
        if (!ctx.permissions.canRead && !ctx.permissions.canAudit) throw new Error('forbidden:history');
    },
    assertCanExecuteAutomation: (ctx: any) => {
        if (!ctx.permissions.canWrite) throw new Error('forbidden:execute');
    },
    matchesFilter: jest.fn(),
}));

jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: jest.fn() }));

import {
    listLiveExecutions,
    cancelExecution,
    dryRunRule,
} from '@/app-layer/usecases/automation-executions';
import {
    AutomationRuleRepository,
    AutomationExecutionRepository,
    matchesFilter,
} from '@/app-layer/automation';
import { makeRequestContext } from '../helpers/make-context';

const ruleRepo = AutomationRuleRepository as jest.Mocked<typeof AutomationRuleRepository>;
const execRepo = AutomationExecutionRepository as jest.Mocked<typeof AutomationExecutionRepository>;
const matches = matchesFilter as jest.Mock;

beforeEach(() => jest.clearAllMocks());

describe('listLiveExecutions', () => {
    it('returns shaped running + recent feeds', async () => {
        mockDb.automationExecution.findMany
            .mockResolvedValueOnce([
                { id: 'e1', ruleId: 'r1', triggerEvent: 'RISK_CREATED', status: 'RUNNING', triggeredBy: 'event', createdAt: new Date(), rule: { name: 'R1' } },
            ])
            .mockResolvedValueOnce([
                { id: 'e1', ruleId: 'r1', triggerEvent: 'RISK_CREATED', status: 'RUNNING', triggeredBy: 'event', createdAt: new Date(), rule: { name: 'R1' } },
            ]);
        const ctx = makeRequestContext('ADMIN');
        const out = await listLiveExecutions(ctx);
        expect(out.running).toHaveLength(1);
        expect(out.running[0].ruleName).toBe('R1');
        expect(out.recent).toHaveLength(1);
    });
});

describe('cancelExecution', () => {
    it('marks an in-flight execution SKIPPED', async () => {
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'RUNNING' } as any);
        execRepo.recordCompletion.mockResolvedValue({
            id: 'e1', status: 'SKIPPED', completedAt: new Date('2026-12-05T09:00:00Z'),
        } as any);
        const ctx = makeRequestContext('EDITOR');
        await cancelExecution(ctx, 'e1');
        expect(execRepo.recordCompletion).toHaveBeenCalledWith(
            mockDb,
            expect.anything(),
            'e1',
            expect.objectContaining({ status: 'SKIPPED' }),
        );
    });

    it('returns a SHAPE, not the row — no payload and no errorStack (#3298)', async () => {
        /*
         * It returned `recordCompletion`'s result, which is a
         * `db.automationExecution.update()` — the whole record, including
         * `triggerPayloadJson` unscrubbed and `errorStack`, which the history
         * feed deliberately omits and which is the one field on this model
         * carrying file paths and internals.
         *
         * Asserted as an EXACT key set rather than by checking the two
         * offenders are absent: a future field added to the model would
         * otherwise ride out on this route without anybody choosing it.
         */
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'RUNNING' } as any);
        execRepo.recordCompletion.mockResolvedValue({
            id: 'e1',
            status: 'SKIPPED',
            completedAt: new Date('2026-12-05T09:00:00Z'),
            triggerPayloadJson: { email: 'farmer@example.test', severity: 'HIGH' },
            errorStack: 'Error: at /app/src/app-layer/automation/dispatcher.ts:120',
            outcomeJson: { cancelled: true },
        } as any);

        const out = await cancelExecution(makeRequestContext('EDITOR'), 'e1');

        expect(Object.keys(out).sort()).toEqual(['completedAt', 'id', 'status']);
        expect(JSON.stringify(out)).not.toContain('farmer@example.test');
        expect(JSON.stringify(out)).not.toContain('dispatcher.ts');
    });

    it('a row that vanished mid-cancel refuses rather than answering null', async () => {
        // `recordCompletion` re-reads and returns null if the row is gone, and
        // that fell through to a `200` with a `null` body — the class #3297
        // owns, forced here by shaping the response.
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'RUNNING' } as any);
        execRepo.recordCompletion.mockResolvedValue(null as any);

        await expect(cancelExecution(makeRequestContext('EDITOR'), 'e1'))
            .rejects.toThrow(/in-flight/i);
    });

    it('refuses to cancel a finished execution', async () => {
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'SUCCEEDED' } as any);
        const ctx = makeRequestContext('EDITOR');
        await expect(cancelExecution(ctx, 'e1')).rejects.toThrow(/in-flight/i);
        expect(execRepo.recordCompletion).not.toHaveBeenCalled();
    });
});

describe('dryRunRule', () => {
    it('evaluates the filter without creating an execution', async () => {
        ruleRepo.getById.mockResolvedValue({ id: 'r1', triggerEvent: 'RISK_CREATED', triggerFilterJson: null } as any);
        execRepo.listForRule.mockResolvedValue([{ triggerPayloadJson: { severity: 'HIGH' } }] as any);
        matches.mockReturnValue(true);
        const ctx = makeRequestContext('EDITOR');
        const out = await dryRunRule(ctx, 'r1');
        expect(out.matches).toBe(true);
        expect(out.triggerEvent).toBe('RISK_CREATED');
        expect(matches).toHaveBeenCalled();
    });

    it('SCRUBS the fallback payload it echoes back (#3298)', async () => {
        /*
         * A dry run with no body echoed the rule's most recent REAL trigger
         * payload, verbatim — bytes the caller never supplied and which the
         * scrubbed history feed next door refuses to show. Neither route sits
         * behind a higher bar than that feed, so this was not a privilege
         * boundary; the control was simply absent.
         */
        ruleRepo.getById.mockResolvedValue({
            id: 'r1', triggerEvent: 'RISK_CREATED', triggerFilterJson: null,
        } as any);
        execRepo.listForRule.mockResolvedValue([{
            triggerPayloadJson: {
                email: 'farmer@example.test',
                apiKey: 'iflk_live_123',
                severity: 'HIGH',
            },
        }] as any);
        matches.mockReturnValue(true);

        const out = await dryRunRule(makeRequestContext('EDITOR'), 'r1');

        expect(out.sampleData).toEqual({
            email: '[redacted]', apiKey: '[redacted]', severity: 'HIGH',
        });

        // EVALUATION saw the real bytes, so `matches` stays truthful about
        // what the rule would really do — a filter keyed on `email` still
        // reports the match it would produce. Only the echo is redacted.
        expect(matches.mock.calls[0][0].data).toEqual({
            email: 'farmer@example.test', apiKey: 'iflk_live_123', severity: 'HIGH',
        });
    });

    it('but echoes CALLER-SUPPLIED sample data as sent', async () => {
        // The caller's own bytes. Redacting them would make the response
        // describe a payload different from the one they asked about, for no
        // gain — they already hold it. Without this case, a blanket scrub
        // would pass the one above.
        ruleRepo.getById.mockResolvedValue({
            id: 'r1', triggerEvent: 'RISK_CREATED', triggerFilterJson: null,
        } as any);
        execRepo.listForRule.mockResolvedValue([] as any);
        matches.mockReturnValue(false);

        const mine = { email: 'me@example.test', severity: 'LOW' };
        const out = await dryRunRule(makeRequestContext('EDITOR'), 'r1', mine);

        expect(out.sampleData).toEqual(mine);
    });
});
