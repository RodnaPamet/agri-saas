/* eslint-disable @typescript-eslint/no-explicit-any -- standard test-mock pattern. */

/**
 * Unit tests for the chained-rule workflow (Automation Epic 7):
 * the pure cycle-detection helper + the rule-chain-dispatch job.
 */

// ─── Pure cycle guard ───
import { followChainHasCycle } from '@/app-layer/usecases/automation-rules';

describe('followChainHasCycle', () => {
    const chain: Record<string, string | null> = { b: 'c', c: null };
    const nextOf = (id: string) => chain[id] ?? null;

    it('returns false for an acyclic chain', () => {
        expect(followChainHasCycle('a', 'b', nextOf)).toBe(false);
    });

    it('detects a chain that loops back to the edited rule', () => {
        const loop: Record<string, string | null> = { b: 'c', c: 'a' };
        expect(followChainHasCycle('a', 'b', (id) => loop[id] ?? null)).toBe(true);
    });

    it('detects a pre-existing cycle among other rules', () => {
        const loop: Record<string, string | null> = { b: 'c', c: 'b' };
        expect(followChainHasCycle('a', 'b', (id) => loop[id] ?? null)).toBe(true);
    });
});

// ─── Chain dispatch job ───
jest.mock('@/lib/prisma', () => ({
    prisma: {
        automationRule: { findFirst: jest.fn(), updateMany: jest.fn() },
        automationExecution: { create: jest.fn() },
    },
}));
jest.mock('@/lib/observability/job-runner', () => ({
    runJob: jest.fn(async (_n: string, fn: () => any) => fn()),
}));
jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: jest.fn() }));

import { runRuleChainDispatch } from '@/app-layer/jobs/rule-chain-dispatch';
import { prisma } from '@/lib/prisma';
import { enqueue } from '@/app-layer/jobs/queue';

const mockPrisma = prisma as any;
const enqueueMock = enqueue as jest.Mock;

beforeEach(() => jest.clearAllMocks());

const basePayload = {
    tenantId: 't1',
    ruleId: 'r2',
    parentExecutionId: 'exec-1',
    triggerEvent: 'RISK_CREATED',
    data: { severity: 'HIGH' },
    depth: 1,
};

describe('runRuleChainDispatch', () => {
    it('creates a chained execution with parent lineage', async () => {
        mockPrisma.automationRule.findFirst.mockResolvedValue({
            id: 'r2',
            actionType: 'NOTIFY_USER',
            nextRuleId: null,
        });
        mockPrisma.automationExecution.create.mockResolvedValue({ id: 'exec-2' });

        const { executionId } = await runRuleChainDispatch(basePayload);

        expect(executionId).toBe('exec-2');
        const createArg = mockPrisma.automationExecution.create.mock.calls[0][0];
        expect(createArg.data).toMatchObject({
            ruleId: 'r2',
            parentExecutionId: 'exec-1',
            triggeredBy: 'chain',
            status: 'SUCCEEDED',
        });
        expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('chains onward when the rule has a nextRuleId', async () => {
        mockPrisma.automationRule.findFirst.mockResolvedValue({
            id: 'r2',
            actionType: 'NOTIFY_USER',
            nextRuleId: 'r3',
            nextRuleDelay: 5,
        });
        mockPrisma.automationExecution.create.mockResolvedValue({ id: 'exec-2' });

        await runRuleChainDispatch(basePayload);

        expect(enqueueMock).toHaveBeenCalledWith(
            'rule-chain-dispatch',
            expect.objectContaining({ ruleId: 'r3', parentExecutionId: 'exec-2', depth: 2 }),
            { delay: 5 * 60_000 },
        );
    });

    it('caps runaway depth (cycle backstop) — no execution created', async () => {
        const { executionId } = await runRuleChainDispatch({ ...basePayload, depth: 99 });
        expect(executionId).toBeNull();
        expect(mockPrisma.automationExecution.create).not.toHaveBeenCalled();
    });

    // ─── PR-F conditional branching ───
    it('PASS branch: matching filter runs the action + follows nextRuleId', async () => {
        mockPrisma.automationRule.findFirst.mockResolvedValue({
            id: 'r2', actionType: 'NOTIFY_USER',
            triggerFilterJson: { severity: 'HIGH' }, // matches basePayload.data
            nextRuleId: 'r-pass', elseRuleId: 'r-else',
        });
        mockPrisma.automationExecution.create.mockResolvedValue({ id: 'exec-2' });

        await runRuleChainDispatch(basePayload);

        const createArg = mockPrisma.automationExecution.create.mock.calls[0][0];
        expect(createArg.data.status).toBe('SUCCEEDED');
        expect(createArg.data.outcomeJson.branch).toBe('pass');
        expect(enqueueMock).toHaveBeenCalledWith(
            'rule-chain-dispatch',
            expect.objectContaining({ ruleId: 'r-pass' }),
            undefined,
        );
    });

    // ─── #3301 success gating ───

    /*
     * A WEBHOOK rule with no `url` in its config is the cheapest real failure
     * available: `fireWebhook` returns `{ ok: false }` before any network or
     * database call, so the executor is exercised for real rather than mocked.
     */
    const failingRule = {
        id: 'r2',
        actionType: 'WEBHOOK' as const,
        actionConfigJson: {},
        triggerFilterJson: { severity: 'HIGH' }, // matches basePayload.data
        nextRuleId: 'r-pass',
        elseRuleId: 'r-else',
    };

    it('a FAILED action STOPS the chain — neither edge is followed (#3301)', async () => {
        mockPrisma.automationRule.findFirst.mockResolvedValue(failingRule);
        mockPrisma.automationExecution.create.mockResolvedValue({ id: 'exec-2' });

        await runRuleChainDispatch(basePayload);

        const createArg = mockPrisma.automationExecution.create.mock.calls[0][0];
        expect(createArg.data.status).toBe('FAILED');
        expect(createArg.data.outcomeJson.branch).toBe('stopped-on-failure');
        // the point of the issue: it used to take the PASS edge here
        expect(enqueueMock).not.toHaveBeenCalled();
    });

    it('the ELSE edge is NOT a failure edge (#3301)', async () => {
        mockPrisma.automationRule.findFirst.mockResolvedValue(failingRule);
        mockPrisma.automationExecution.create.mockResolvedValue({ id: 'exec-2' });

        await runRuleChainDispatch(basePayload);

        // `r-else` is configured and must stay unreached: a failed action is
        // not a false condition, and a rule downstream of the else edge is
        // written to handle the latter.
        const enqueuedIds = enqueueMock.mock.calls.map(
            (c: unknown[]) => (c[1] as { ruleId?: string } | undefined)?.ruleId,
        );
        expect(enqueuedIds).not.toContain('r-else');
        expect(enqueuedIds).not.toContain('r-pass');
    });

    it('a FAILED action still records the execution and bumps the counter', async () => {
        mockPrisma.automationRule.findFirst.mockResolvedValue(failingRule);
        mockPrisma.automationExecution.create.mockResolvedValue({ id: 'exec-2' });

        const { executionId } = await runRuleChainDispatch(basePayload);

        // Stopping the chain must not also swallow the step itself — the
        // FAILED row IS what an operator finds, so it has to exist.
        expect(executionId).toBe('exec-2');
        expect(mockPrisma.automationExecution.create).toHaveBeenCalledTimes(1);
        expect(mockPrisma.automationRule.updateMany).toHaveBeenCalledTimes(1);
    });

    it('ELSE branch: non-matching filter skips the action + follows elseRuleId', async () => {
        mockPrisma.automationRule.findFirst.mockResolvedValue({
            id: 'r2', actionType: 'NOTIFY_USER',
            triggerFilterJson: { severity: 'CRITICAL' }, // does NOT match HIGH
            nextRuleId: 'r-pass', elseRuleId: 'r-else',
        });
        mockPrisma.automationExecution.create.mockResolvedValue({ id: 'exec-2' });

        await runRuleChainDispatch(basePayload);

        const createArg = mockPrisma.automationExecution.create.mock.calls[0][0];
        expect(createArg.data.status).toBe('SKIPPED');
        expect(createArg.data.outcomeJson.branch).toBe('else');
        // action skipped → rule counter not bumped
        expect(mockPrisma.automationRule.updateMany).not.toHaveBeenCalled();
        expect(enqueueMock).toHaveBeenCalledWith(
            'rule-chain-dispatch',
            expect.objectContaining({ ruleId: 'r-else' }),
            undefined,
        );
    });
});
