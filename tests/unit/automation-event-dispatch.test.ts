/**
 * Unit Test: automation-event-dispatch job executor.
 *
 * Pins the per-event dispatch contract against a mocked Prisma:
 *   - loads only ENABLED, non-deleted rules scoped to event.tenantId
 *     and event.event
 *   - skips rules whose triggerFilterJson doesn't match event.data
 *   - inserts a PENDING AutomationExecution per matching rule and
 *     advances it to SUCCEEDED
 *   - bumps the rule's executionCount + lastTriggeredAt
 *   - treats Prisma P2002 (idempotency collision) as a silent skip
 *   - fails the dispatch on tenantId mismatch (producer-bug guard)
 */

jest.mock('@/lib/observability/job-runner', () => ({
    runJob: jest.fn(
        async (_name: string, fn: () => Promise<unknown>) => fn()
    ),
}));

// Build the mock BEFORE importing the executor so the import binds
// to the mocked prisma client.
const automationRule = {
    findMany: jest.fn(),
};
const automationExecution = {
    create: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
};
const automationRuleUpdate = {
    updateMany: jest.fn(),
};

// The chained-rule enqueue is a dynamic `import('./queue')`, which
// constructs a real BullMQ queue (and reaches for Redis) unless mocked. No
// rule fixture carried a `nextRuleId` before #3301, which is why the suite
// had no chain case and no queue mock.
const enqueue = jest.fn();
jest.mock('@/app-layer/jobs/queue', () => ({
    enqueue: (...args: unknown[]) => enqueue(...args),
}));

jest.mock('@/lib/prisma', () => ({
    prisma: {
        automationRule: {
            findMany: (...args: unknown[]) => automationRule.findMany(...args),
            updateMany: (...args: unknown[]) =>
                automationRuleUpdate.updateMany(...args),
        },
        automationExecution: {
            create: (...args: unknown[]) => automationExecution.create(...args),
            update: (...args: unknown[]) => automationExecution.update(...args),
            updateMany: (...args: unknown[]) =>
                automationExecution.updateMany(...args),
        },
    },
}));

import { Prisma } from '@prisma/client';
import { runAutomationEventDispatch } from '@/app-layer/jobs/automation-event-dispatch';
import type { AutomationEventDispatchPayload } from '@/app-layer/jobs/types';

function makePayload(
    overrides?: Partial<AutomationEventDispatchPayload['event']>
): AutomationEventDispatchPayload {
    const event = {
        event: 'RISK_CREATED',
        tenantId: 'tenant-A',
        entityType: 'Risk',
        entityId: 'risk-1',
        actorUserId: 'user-1',
        emittedAt: new Date().toISOString(),
        stableKey: 'risk-1',
        data: { title: 'SQLi', score: 20, category: 'SECURITY' },
        ...overrides,
    };
    return { tenantId: event.tenantId, event };
}

function rule(overrides: Partial<{
    id: string;
    triggerFilterJson: Record<string, string | number | boolean> | null;
    actionType: string;
    actionConfigJson: Record<string, unknown>;
    nextRuleId: string | null;
    nextRuleDelay: number | null;
    elseRuleId: string | null;
}> = {}) {
    return {
        id: 'rule-1',
        tenantId: 'tenant-A',
        name: 'N',
        description: null,
        triggerEvent: 'RISK_CREATED',
        triggerFilterJson: null,
        actionType: 'NOTIFY_USER',
        actionConfigJson: {},
        nextRuleId: null,
        nextRuleDelay: null,
        elseRuleId: null,
        status: 'ENABLED',
        priority: 0,
        executionCount: 0,
        lastTriggeredAt: null,
        createdByUserId: null,
        updatedByUserId: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
        ...overrides,
    };
}

describe('runAutomationEventDispatch', () => {
    beforeEach(() => {
        automationRule.findMany.mockReset();
        automationExecution.create.mockReset();
        automationExecution.update.mockReset();
        automationExecution.updateMany.mockReset();
        automationRuleUpdate.updateMany.mockReset();

        automationExecution.create.mockResolvedValue({ id: 'exec-1' });
        automationExecution.update.mockResolvedValue({ id: 'exec-1' });
        automationExecution.updateMany.mockResolvedValue({ count: 1 });
        automationRuleUpdate.updateMany.mockResolvedValue({ count: 1 });
        enqueue.mockReset();
        enqueue.mockResolvedValue(undefined);
    });

    it('scopes rule lookup to tenantId + triggerEvent + ENABLED + not-deleted', async () => {
        automationRule.findMany.mockResolvedValue([]);

        await runAutomationEventDispatch(makePayload());

        const call = automationRule.findMany.mock.calls[0][0];
        expect(call.where).toEqual({
            tenantId: 'tenant-A',
            triggerEvent: 'RISK_CREATED',
            status: 'ENABLED',
            deletedAt: null,
        });
        expect(call.orderBy).toEqual([
            { priority: 'desc' },
            { createdAt: 'asc' },
        ]);
    });

    it('creates an execution row per matching rule and advances to SUCCEEDED', async () => {
        automationRule.findMany.mockResolvedValue([rule()]);

        const result = await runAutomationEventDispatch(makePayload());

        expect(result.rulesConsidered).toBe(1);
        expect(result.rulesMatched).toBe(1);
        expect(result.executionsCreated).toBe(1);
        expect(result.executionsFailed).toBe(0);

        // Pending insert
        const createArgs = automationExecution.create.mock.calls[0][0];
        expect(createArgs.data.tenantId).toBe('tenant-A');
        expect(createArgs.data.ruleId).toBe('rule-1');
        expect(createArgs.data.status).toBe('PENDING');
        expect(createArgs.data.triggerEvent).toBe('RISK_CREATED');
        expect(createArgs.data.idempotencyKey).toBe(
            'rule-1:RISK_CREATED:risk-1'
        );
        expect(createArgs.data.triggeredBy).toBe('event');

        // PENDING → RUNNING
        const runningArgs = automationExecution.updateMany.mock.calls[0][0];
        expect(runningArgs.where).toEqual({
            id: 'exec-1',
            tenantId: 'tenant-A',
            status: 'PENDING',
        });
        expect(runningArgs.data.status).toBe('RUNNING');

        // RUNNING → SUCCEEDED, through `updateMany` and PREDICATED on the
        // row still being RUNNING since #3300. It was an unconditional
        // `update`, which is what overwrote an operator's cancellation.
        const completeArgs = automationExecution.updateMany.mock.calls[1][0];
        expect(completeArgs.where).toEqual({ id: 'exec-1', status: 'RUNNING' });
        expect(completeArgs.data.status).toBe('SUCCEEDED');
        expect(completeArgs.data.outcomeJson).toMatchObject({
            actionType: 'NOTIFY_USER',
        });
        expect(completeArgs.data.completedAt).toBeInstanceOf(Date);

        // Rule counter bumped
        const bumpArgs = automationRuleUpdate.updateMany.mock.calls[0][0];
        expect(bumpArgs.where).toEqual({
            id: 'rule-1',
            tenantId: 'tenant-A',
        });
        expect(bumpArgs.data.executionCount).toEqual({ increment: 1 });
        expect(bumpArgs.data.lastTriggeredAt).toBeInstanceOf(Date);
    });

    it('a CANCELLED row is not claimed, and the action never runs — #3300', async () => {
        /*
         * The cheap half of a real interrupt, and it needed no new mechanism.
         *
         * The `PENDING → RUNNING` claim was already an `updateMany` with
         * `status: 'PENDING'` in its predicate, and its comment said that
         * "prevents double-advance if two workers somehow held the same row".
         * It did not: nothing read the count, so both workers carried on into
         * the action. Reading it makes the claim real AND makes a cancellation
         * of a not-yet-started execution genuinely stop the work — the row IS
         * the token for a row that has not begun.
         */
        automationRule.findMany.mockResolvedValue([rule()]);
        // The operator cancelled between the insert and the claim, so the row
        // is SKIPPED and the predicate matches nothing.
        automationExecution.updateMany.mockResolvedValueOnce({ count: 0 });

        const result = await runAutomationEventDispatch(makePayload());

        // Claimed once (and failed), then NOTHING — no close, no rule-counter
        // bump. Asserting the call count is the assertion: a version that
        // proceeded would close the row and overwrite the cancellation.
        expect(automationExecution.updateMany).toHaveBeenCalledTimes(1);
        expect(automationRuleUpdate.updateMany).not.toHaveBeenCalled();
        // Not counted as a failure either: nobody failed, somebody stopped it.
        expect(result.executionsFailed).toBe(0);
    });

    it('the close is CONDITIONAL on still being RUNNING — #3300', async () => {
        /*
         * The other half. An operator who cancels a row that is ALREADY
         * running cannot stop the action — that needs a token threaded
         * through the handlers — but the row must stop claiming the work
         * succeeded uninterrupted.
         *
         * It was an unconditional `update`, so the common case (watching a
         * slow execution in the live monitor and cancelling it) ended with
         * `SUCCEEDED`, `errorMessage: null`, and the operator's
         * `cancelled: true` replaced. `cancelledBy` is the only record of who
         * intervened and it was the field overwritten.
         */
        automationRule.findMany.mockResolvedValue([rule()]);

        await runAutomationEventDispatch(makePayload());

        // Every write to the execution row carries a status predicate. The
        // assertion is on the PREDICATE rather than on a status value,
        // because what was wrong was the absence of one.
        const closes = automationExecution.updateMany.mock.calls.slice(1);
        expect(closes.length).toBeGreaterThan(0);
        for (const [args] of closes) {
            expect(args.where).toMatchObject({ status: 'RUNNING' });
        }
        // And nothing reaches the single-row `update`, which is what threw on
        // a vanished row and overwrote a cancelled one.
        expect(automationExecution.update).not.toHaveBeenCalled();
    });

    it('skips rules whose filter does not match', async () => {
        automationRule.findMany.mockResolvedValue([
            rule({ triggerFilterJson: { category: 'PRIVACY' } }),
        ]);

        const result = await runAutomationEventDispatch(makePayload());

        expect(result.rulesConsidered).toBe(1);
        expect(result.rulesMatched).toBe(0);
        expect(result.executionsCreated).toBe(0);
        expect(result.executionsSkippedFilter).toBe(1);
        expect(automationExecution.create).not.toHaveBeenCalled();
    });

    it('treats Prisma P2002 on execution claim as silent duplicate-skip', async () => {
        automationRule.findMany.mockResolvedValue([rule()]);
        automationExecution.create.mockRejectedValueOnce(
            new Prisma.PrismaClientKnownRequestError(
                'Unique constraint failed',
                { code: 'P2002', clientVersion: 'test', meta: {} }
            )
        );

        const result = await runAutomationEventDispatch(makePayload());

        expect(result.executionsCreated).toBe(0);
        expect(result.executionsSkippedDuplicate).toBe(1);
        expect(result.executionsFailed).toBe(0);
        expect(automationExecution.update).not.toHaveBeenCalled();
    });

    it('counts non-P2002 claim failures as failed, not skipped', async () => {
        automationRule.findMany.mockResolvedValue([rule()]);
        automationExecution.create.mockRejectedValueOnce(
            new Error('connection lost')
        );

        const result = await runAutomationEventDispatch(makePayload());

        expect(result.executionsFailed).toBe(1);
        expect(result.executionsSkippedDuplicate).toBe(0);
    });

    it('marks the execution FAILED when the action step throws', async () => {
        automationRule.findMany.mockResolvedValue([rule()]);
        // Both closes are `updateMany` since #3300, so the mid-flight
        // failure is simulated on the SECOND call: the first is the
        // PENDING → RUNNING claim, which must succeed or nothing runs.
        automationExecution.updateMany
            .mockResolvedValueOnce({ count: 1 })          // the claim
            .mockImplementationOnce(async () => { throw new Error('boom'); })
            .mockResolvedValueOnce({ count: 1 });         // the FAILED write

        const result = await runAutomationEventDispatch(makePayload());

        expect(result.executionsFailed).toBe(1);
        const failedArgs = automationExecution.updateMany.mock.calls[2][0];
        expect(failedArgs.data.status).toBe('FAILED');
        expect(failedArgs.data.errorMessage).toBe('boom');
        expect(failedArgs.data.completedAt).toBeInstanceOf(Date);
        // Predicated too, so a thrown action cannot relabel a cancelled row
        // `FAILED` — which would replace "somebody stopped this" with "this
        // broke".
        expect(failedArgs.where).toMatchObject({ status: 'RUNNING' });
    });

    it('throws on tenantId mismatch between payload and event', async () => {
        const bad: AutomationEventDispatchPayload = {
            tenantId: 'tenant-A',
            event: {
                event: 'RISK_CREATED',
                tenantId: 'tenant-B', // MISMATCH
                entityType: 'Risk',
                entityId: 'r-1',
                actorUserId: null,
                emittedAt: new Date().toISOString(),
                data: {},
            },
        };

        await expect(runAutomationEventDispatch(bad)).rejects.toThrow(
            /tenantId mismatch/
        );
        expect(automationRule.findMany).not.toHaveBeenCalled();
    });

    it('omits idempotencyKey when producer did not supply stableKey', async () => {
        automationRule.findMany.mockResolvedValue([rule()]);

        await runAutomationEventDispatch(
            makePayload({ stableKey: undefined })
        );

        const createArgs = automationExecution.create.mock.calls[0][0];
        expect(createArgs.data.idempotencyKey).toBeNull();
    });

    it('processes rules in priority order (highest first)', async () => {
        // Produce rules ordered by the findMany call (prisma orderBy
        // already sorts priority desc, so the mock returns them
        // pre-sorted).
        automationRule.findMany.mockResolvedValue([
            rule({ id: 'rule-high' }),
            rule({ id: 'rule-low' }),
        ]);

        await runAutomationEventDispatch(makePayload());

        // Two pending inserts in the order returned.
        const createCalls = automationExecution.create.mock.calls;
        expect(createCalls.length).toBe(2);
        expect(createCalls[0][0].data.ruleId).toBe('rule-high');
        expect(createCalls[1][0].data.ruleId).toBe('rule-low');
    });

    // ─── #3301 — the chain is success-gated ───

    /*
     * A WEBHOOK rule with no `url` in its config is the cheapest real failure
     * available: `fireWebhook` returns `{ ok: false }` before any network or
     * database call, so the executor runs for real rather than mocked.
     */
    const failingChainRule = () =>
        rule({
            id: 'rule-chain',
            actionType: 'WEBHOOK',
            actionConfigJson: {},
            nextRuleId: 'rule-next',
        });

    it('enqueues the chain when the action SUCCEEDS', async () => {
        automationRule.findMany.mockResolvedValue([
            rule({ id: 'rule-chain', nextRuleId: 'rule-next', nextRuleDelay: 5 }),
        ]);

        await runAutomationEventDispatch(makePayload());

        expect(enqueue).toHaveBeenCalledWith(
            'rule-chain-dispatch',
            expect.objectContaining({
                ruleId: 'rule-next',
                parentExecutionId: 'exec-1',
                depth: 1,
            }),
            { delay: 5 * 60_000 }
        );
    });

    it('does NOT enqueue the chain when the action FAILED — #3301', async () => {
        automationRule.findMany.mockResolvedValue([failingChainRule()]);

        const result = await runAutomationEventDispatch(makePayload());

        // The failure is real, not a fixture artefact. Both the PENDING →
        // RUNNING claim and the close are `updateMany` since #3300, so the
        // close is found by its payload rather than by a call index.
        expect(result.executionsFailed).toBe(1);
        const closes = automationExecution.updateMany.mock.calls.filter(
            (c) => (c[0] as { data?: { status?: string } })?.data?.status === 'FAILED'
        );
        expect(closes).toHaveLength(1);
        // The issue: `outcome.ok` was read two statements earlier and not
        // consulted here, so the next step ran assuming this one worked.
        expect(enqueue).not.toHaveBeenCalled();
    });

    it('a FAILED step is TERMINAL, not an ELSE branch — #3301', async () => {
        automationRule.findMany.mockResolvedValue([
            rule({
                id: 'rule-chain',
                actionType: 'WEBHOOK',
                actionConfigJson: {},
                nextRuleId: 'rule-next',
                elseRuleId: 'rule-else',
            }),
        ]);

        await runAutomationEventDispatch(makePayload());

        // Neither edge. `elseRuleId` means "the condition did not match", and
        // this dispatcher never reaches it in any case — a non-matching rule
        // is filtered out before an execution exists.
        const enqueuedIds = enqueue.mock.calls.map((c) => (c[1] as { ruleId?: string })?.ruleId);
        expect(enqueuedIds).not.toContain('rule-next');
        expect(enqueuedIds).not.toContain('rule-else');
    });

    it('a thrown action was already terminal, and stays so', async () => {
        automationRule.findMany.mockResolvedValue([
            rule({ id: 'rule-chain', nextRuleId: 'rule-next' }),
        ]);
        // Fail the CLOSE so the catch arm runs with the chain edge
        // configured. The first `updateMany` is the #3300 claim and must
        // succeed, or the row is never claimed and the action never runs.
        automationExecution.updateMany
            .mockResolvedValueOnce({ count: 1 })
            .mockRejectedValueOnce(new Error('close exploded'))
            .mockResolvedValue({ count: 1 });

        const result = await runAutomationEventDispatch(makePayload());

        expect(result.executionsFailed).toBe(1);
        expect(enqueue).not.toHaveBeenCalled();
    });
});
