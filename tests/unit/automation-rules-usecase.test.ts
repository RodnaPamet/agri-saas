/* eslint-disable @typescript-eslint/no-explicit-any -- standard test-mock pattern. */

/**
 * Unit tests for `src/app-layer/usecases/automation-rules.ts`
 * (Workflow Automation Epic 1).
 *
 * Covers the RBAC gate (read vs manage), tenant-context delegation to the
 * repository, free-text sanitisation, audit emission on mutation, and the
 * notFound paths.
 */

const mockDb = { __db: true } as any;

jest.mock('@/lib/db-context', () => ({
    runInTenantContext: jest.fn(async (_ctx: any, fn: (db: any) => any) => fn(mockDb)),
}));

jest.mock('@/app-layer/automation', () => ({
    AutomationRuleRepository: {
        list: jest.fn(),
        getById: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        archive: jest.fn(),
        toggle: jest.fn(),
    },
    assertCanReadAutomation: (ctx: any) => {
        if (!ctx.permissions.canRead) throw new Error('forbidden:read');
    },
    assertCanManageAutomation: (ctx: any) => {
        if (!ctx.permissions.canAdmin) throw new Error('forbidden:manage');
    },
}));

jest.mock('@/app-layer/events/audit', () => ({ logEvent: jest.fn() }));

jest.mock('@/lib/security/sanitize', () => ({
    sanitizePlainText: jest.fn((s: string) => `SAN::${s}`),
}));

import {
    listAutomationRules,
    getAutomationRule,
    createAutomationRule,
    updateAutomationRule,
    archiveAutomationRule,
    toggleAutomationRule,
} from '@/app-layer/usecases/automation-rules';
import { AutomationRuleRepository } from '@/app-layer/automation';
import { logEvent } from '@/app-layer/events/audit';
import { makeRequestContext } from '../helpers/make-context';

const repo = AutomationRuleRepository as jest.Mocked<typeof AutomationRuleRepository>;

beforeEach(() => jest.clearAllMocks());

const baseInput = {
    name: 'My rule',
    triggerEvent: 'RISK_CREATED',
    actionType: 'NOTIFY_USER' as const,
    actionConfig: { userIds: ['u1'], message: 'hi' },
};

describe('automation-rules usecase — RBAC', () => {
    it('listAutomationRules rejects a caller without read', async () => {
        const ctx = makeRequestContext('READER', {
            permissions: { canRead: false } as any,
        });
        await expect(listAutomationRules(ctx)).rejects.toThrow('forbidden:read');
        expect(repo.list).not.toHaveBeenCalled();
    });

    it('createAutomationRule rejects a non-admin (EDITOR)', async () => {
        const ctx = makeRequestContext('EDITOR');
        await expect(createAutomationRule(ctx, baseInput as any)).rejects.toThrow(
            'forbidden:manage',
        );
        expect(repo.create).not.toHaveBeenCalled();
    });
});

describe('automation-rules usecase — delegation + audit', () => {
    it('listAutomationRules delegates to the repo with filters', async () => {
        repo.list.mockResolvedValue([{ id: 'r1' }] as any);
        const ctx = makeRequestContext('ADMIN');
        const out = await listAutomationRules(ctx, { status: 'ENABLED' } as any);
        expect(repo.list).toHaveBeenCalledWith(mockDb, ctx, { status: 'ENABLED' });
        expect(out).toEqual([{ id: 'r1' }]);
    });

    it('createAutomationRule sanitises name + description and audits', async () => {
        repo.create.mockResolvedValue({
            id: 'r2',
            name: 'SAN::My rule',
            triggerEvent: 'RISK_CREATED',
            actionType: 'NOTIFY_USER',
            status: 'DRAFT',
        } as any);
        const ctx = makeRequestContext('ADMIN');
        await createAutomationRule(ctx, { ...baseInput, description: 'desc' } as any);
        // name + description routed through the sanitiser
        expect(repo.create).toHaveBeenCalledWith(
            mockDb,
            ctx,
            expect.objectContaining({ name: 'SAN::My rule', description: 'SAN::desc' }),
        );
        expect(logEvent).toHaveBeenCalledWith(
            mockDb,
            ctx,
            expect.objectContaining({
                action: 'AUTOMATION_RULE_CREATED',
                entityType: 'AutomationRule',
                entityId: 'r2',
            }),
        );
    });

    it('updateAutomationRule rejects a chain that loops back (cycle guard)', async () => {
        repo.getById.mockImplementation((_db: any, _ctx: any, id: string) =>
            Promise.resolve(id === 'r2' ? ({ id: 'r2', nextRuleId: 'r1' } as any) : null),
        );
        const ctx = makeRequestContext('ADMIN');
        await expect(
            updateAutomationRule(ctx, 'r1', { nextRuleId: 'r2' }),
        ).rejects.toThrow(/cycle/i);
        expect(repo.update).not.toHaveBeenCalled();
    });

    it('rejects a cycle closed through the ELSE edge — #3299', async () => {
        /*
         * The edge that became reachable. `elseRuleId` was settable through
         * the process-map canvas alone, so the guard walking `nextRuleId`
         * only was adequate; forwarding the field from the API is what makes
         * a loop closable through it.
         *
         * `MAX_CHAIN_DEPTH` in the dispatcher is NOT this: it is a cap, so
         * without a refusal here the caller gets a 200 and the loop runs to
         * the cap on every fire. A mutation reverting the walk to
         * `nextRuleId` survived the whole suite until this case existed.
         */
        repo.getById.mockImplementation((_db: unknown, _ctx: unknown, id: string) =>
            Promise.resolve(id === 'r2' ? ({ id: 'r2', elseRuleId: 'r1' } as never) : null),
        );

        await expect(
            updateAutomationRule(makeRequestContext('ADMIN'), 'r1', { elseRuleId: 'r2' }),
        ).rejects.toThrow(/cycle/i);
        expect(repo.update).not.toHaveBeenCalled();
    });

    it('and a cycle closed through a MIXED pair of edges — #3299', async () => {
        // r1 --else--> r2 --next--> r1. Neither edge alone closes it, so a
        // guard that followed one kind and not the other would miss this even
        // after being taught about `elseRuleId`.
        repo.getById.mockImplementation((_db: unknown, _ctx: unknown, id: string) =>
            Promise.resolve(id === 'r2' ? ({ id: 'r2', nextRuleId: 'r1' } as never) : null),
        );

        await expect(
            updateAutomationRule(makeRequestContext('ADMIN'), 'r1', { elseRuleId: 'r2' }),
        ).rejects.toThrow(/cycle/i);
        expect(repo.update).not.toHaveBeenCalled();
    });

    it('but an ACYCLIC else edge is allowed — the control', async () => {
        // Without this, a guard that refused every `elseRuleId` would pass
        // both cases above while making the field unusable.
        repo.getById.mockImplementation((_db: unknown, _ctx: unknown, id: string) =>
            Promise.resolve(id === 'r2' ? ({ id: 'r2', nextRuleId: null, elseRuleId: null } as never) : null),
        );
        repo.update.mockResolvedValue({ id: 'r1', name: 'Rule' } as never);

        await expect(
            updateAutomationRule(makeRequestContext('ADMIN'), 'r1', { elseRuleId: 'r2' }),
        ).resolves.toBeDefined();
        expect(repo.update).toHaveBeenCalled();
    });

    it('updateAutomationRule throws notFound when the rule is missing', async () => {
        repo.update.mockResolvedValue(null as any);
        const ctx = makeRequestContext('ADMIN');
        await expect(
            updateAutomationRule(ctx, 'missing', { priority: 5 }),
        ).rejects.toThrow(/not found/i);
        expect(logEvent).not.toHaveBeenCalled();
    });

    it('getAutomationRule throws notFound when absent', async () => {
        repo.getById.mockResolvedValue(null as any);
        const ctx = makeRequestContext('ADMIN');
        await expect(getAutomationRule(ctx, 'nope')).rejects.toThrow(/not found/i);
    });

    it('toggleAutomationRule enables a rule and audits ENABLED', async () => {
        repo.toggle.mockResolvedValue({ id: 'r4', name: 'Tog', status: 'ENABLED' } as any);
        const ctx = makeRequestContext('ADMIN');
        await toggleAutomationRule(ctx, 'r4', 'ENABLED');
        expect(repo.toggle).toHaveBeenCalledWith(mockDb, ctx, 'r4', 'ENABLED');
        expect(logEvent).toHaveBeenCalledWith(
            mockDb,
            ctx,
            expect.objectContaining({ action: 'AUTOMATION_RULE_ENABLED', entityId: 'r4' }),
        );
    });

    it('toggleAutomationRule throws notFound when the rule is archived/missing', async () => {
        repo.toggle.mockResolvedValue(null as any);
        const ctx = makeRequestContext('ADMIN');
        await expect(toggleAutomationRule(ctx, 'gone', 'DISABLED')).rejects.toThrow(
            /not found|archived/i,
        );
        expect(logEvent).not.toHaveBeenCalled();
    });

    it('toggleAutomationRule rejects a non-admin', async () => {
        const ctx = makeRequestContext('EDITOR');
        await expect(toggleAutomationRule(ctx, 'r4', 'ENABLED')).rejects.toThrow(
            'forbidden:manage',
        );
        expect(repo.toggle).not.toHaveBeenCalled();
    });

    it('archiveAutomationRule audits and returns the archived rule', async () => {
        repo.archive.mockResolvedValue({ id: 'r3', name: 'Old', deletedAt: new Date() } as never);
        const ctx = makeRequestContext('ADMIN');
        await archiveAutomationRule(ctx, 'r3');
        expect(repo.archive).toHaveBeenCalledWith(mockDb, ctx, 'r3');
        expect(logEvent).toHaveBeenCalledWith(
            mockDb,
            ctx,
            expect.objectContaining({ action: 'AUTOMATION_RULE_ARCHIVED', entityId: 'r3' }),
        );
    });

    it('a REPEAT archive refuses, and audits nothing — #3297', async () => {
        /*
         * The second DELETE of the same rule. `archive` filters
         * `deletedAt: null` and answers null; the usecase guarded on
         * `getById`, which has no such clause, so the 404 never fired and
         * `jsonResponse(null)` made this a 200 with a body of `null`.
         *
         * Both halves are asserted, and the second is the serious one: the
         * audit row was written unconditionally after the no-op, carrying
         * `operation: 'archived'` and the rule's name, so the hash chain was
         * intact around a claim that was false. A status-only test would pass
         * on a version that refused AFTER writing it.
         */
        repo.archive.mockResolvedValue(null as never);
        const ctx = makeRequestContext('ADMIN');

        await expect(archiveAutomationRule(ctx, 'r3'))
            .rejects.toThrow(/not found, or it has already been archived/i);

        expect(logEvent).not.toHaveBeenCalled();
    });

    it('and it no longer consults getById at all — the wrong read', async () => {
        // `getById` finding an archived row is exactly what made the 404 miss.
        // Asserting it is not called pins the FIX rather than its symptom: a
        // version that called both and then guarded correctly would pass the
        // case above while leaving the disagreement in place to be re-broken.
        repo.archive.mockResolvedValue({ id: 'r3', name: 'Old' } as never);
        await archiveAutomationRule(makeRequestContext('ADMIN'), 'r3');
        expect(repo.getById).not.toHaveBeenCalled();
    });
});
