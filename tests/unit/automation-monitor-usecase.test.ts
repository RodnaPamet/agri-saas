/**
 * Unit tests for the live-monitor usecases (Automation Epic 10):
 * listLiveExecutions, cancelExecution, dryRunRule.
 *
 * ## No blanket directive here, and nothing left for one to suppress
 *
 * This file opened with a file-level disable of
 * `@typescript-eslint/no-explicit-any`, reasoned as "standard test-mock
 * pattern" — and that did not make the casts free. `npm run lint` is a ratchet
 * over warnings AND SUPPRESSIONS, so every cast beneath it was counted. Three
 * added by #3298's cases took the total from 1584 to 1587 and failed the Lint
 * gate: the ceiling working exactly as designed, since muting a finding costs
 * what leaving it costs.
 *
 * So all nine went — `as never` in the argument positions, a shallow
 * `TestCtx` for the two permission gates, and a real type on `mockDb`, whose
 * properties are READ and so cannot be `never`. Suppressions 1587 to 1568.
 *
 * Keep new cases that way rather than restoring the directive. An INERT
 * directive is its own ceiling line, which this file tripped for one run
 * while the casts were gone and the directive was not.
 */

/** Only the permission flags these two gates read. A TYPE, so hoisting is moot. */
interface TestCtx {
    permissions: { canRead?: boolean; canAudit?: boolean; canWrite?: boolean };
}

/**
 * Typed shallowly rather than cast — the one place `as never` cannot serve,
 * since this value's properties are READ (`mockDb.automationExecution.
 * findMany`) and `never` has none.
 */
const mockDb: { automationExecution: { findMany: jest.Mock } } = {
    automationExecution: { findMany: jest.fn() },
};

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(
        async (_ctx: unknown, fn: (db: typeof mockDb) => unknown) => fn(mockDb),
    ),
}));

jest.mock('@/app-layer/automation', () => ({
    AutomationRuleRepository: { getById: jest.fn() },
    AutomationExecutionRepository: {
        getById: jest.fn(),
        recordCompletion: jest.fn(),
        listForRule: jest.fn(),
        listForRulePaginated: jest.fn(),
    },
    assertCanReadAutomationHistory: (ctx: TestCtx) => {
        if (!ctx.permissions.canRead && !ctx.permissions.canAudit) throw new Error('forbidden:history');
    },
    assertCanExecuteAutomation: (ctx: TestCtx) => {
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
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'RUNNING' } as never);
        execRepo.recordCompletion.mockResolvedValue({
            id: 'e1', status: 'SKIPPED', completedAt: new Date('2026-12-05T09:00:00Z'),
        } as never);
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
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'RUNNING' } as never);
        execRepo.recordCompletion.mockResolvedValue({
            id: 'e1',
            status: 'SKIPPED',
            completedAt: new Date('2026-12-05T09:00:00Z'),
            triggerPayloadJson: { email: 'farmer@example.test', severity: 'HIGH' },
            errorStack: 'Error: at /app/src/app-layer/automation/dispatcher.ts:120',
            outcomeJson: { cancelled: true },
        } as never);

        const out = await cancelExecution(makeRequestContext('EDITOR'), 'e1');

        expect(Object.keys(out).sort()).toEqual(['completedAt', 'id', 'status']);
        expect(JSON.stringify(out)).not.toContain('farmer@example.test');
        expect(JSON.stringify(out)).not.toContain('dispatcher.ts');
    });

    it('a row that vanished mid-cancel refuses rather than answering null', async () => {
        // `recordCompletion` re-reads and returns null if the row is gone, and
        // that fell through to a `200` with a `null` body — the class #3297
        // owns, forced here by shaping the response.
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'RUNNING' } as never);
        execRepo.recordCompletion.mockResolvedValue(null as never);

        // The CODE, not the sentence. These asserted `/in-flight/i` and went
        // red the moment #3298 coded the refusal and reworded it — the same
        // trap the DEK-rotation suite had, in a test written an hour earlier.
        await expect(cancelExecution(makeRequestContext('EDITOR'), 'e1'))
            .rejects.toMatchObject({ status: 400, code: 'EXECUTION_NOT_IN_FLIGHT' });
    });

    it('refuses to cancel a finished execution', async () => {
        execRepo.getById.mockResolvedValue({ id: 'e1', status: 'SUCCEEDED' } as never);
        const ctx = makeRequestContext('EDITOR');
        await expect(cancelExecution(ctx, 'e1'))
            .rejects.toMatchObject({ status: 400, code: 'EXECUTION_NOT_IN_FLIGHT' });
        expect(execRepo.recordCompletion).not.toHaveBeenCalled();
    });
});

describe('dryRunRule', () => {
    it('evaluates the filter without creating an execution', async () => {
        ruleRepo.getById.mockResolvedValue({ id: 'r1', triggerEvent: 'RISK_CREATED', triggerFilterJson: null } as never);
        execRepo.listForRule.mockResolvedValue([{ triggerPayloadJson: { severity: 'HIGH' } }] as never);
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
        } as never);
        execRepo.listForRule.mockResolvedValue([{
            triggerPayloadJson: {
                email: 'farmer@example.test',
                apiKey: 'iflk_live_123',
                severity: 'HIGH',
            },
        }] as never);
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
        } as never);
        execRepo.listForRule.mockResolvedValue([] as never);
        matches.mockReturnValue(false);

        const mine = { email: 'me@example.test', severity: 'LOW' };
        const out = await dryRunRule(makeRequestContext('EDITOR'), 'r1', mine);

        expect(out.sampleData).toEqual(mine);
    });
});
