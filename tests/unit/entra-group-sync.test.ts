/* eslint-disable @typescript-eslint/no-explicit-any -- test-mock pattern. */
/**
 * EI-3 — Entra group → role enforcement at sign-in.
 *
 * `syncEntraMembershipRole` is exercised with an injected mock DB; what the verdict
 * does to a session is `tests/integration/entra-gate-per-farm.test.ts`. Covers
 * role sync, the gate, and — critically — OWNER immunity (a mapping must never demote / lock out an owner).
 */
const mockAppend = jest.fn();
const mockMetric = jest.fn();
jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {} }));
jest.mock('@/lib/tenant-context', () => ({
    ROLE_ORDER: { OWNER: 5, ADMIN: 4, EDITOR: 3, AUDITOR: 2, READER: 1, MECHANISATOR: 1 },
}));
jest.mock('@/lib/audit', () => ({ __esModule: true, appendAuditEntry: (...a: unknown[]) => mockAppend(...a) }));
jest.mock('@/lib/observability/metrics', () => ({
    __esModule: true,
    recordEntraRoleSync: (...a: unknown[]) => mockMetric(...a),
}));
jest.mock('@/lib/observability/edge-logger', () => ({
    __esModule: true,
    edgeLogger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import {
    syncEntraMembershipRole,
    type EntraSyncDb,
} from '@/lib/auth/entra-group-sync';

const GUID = '11111111-1111-4111-8111-111111111111';
const validConfig = {
    aadTenantId: GUID,
    clientId: '22222222-2222-4222-8222-222222222222',
    groupClaimMode: 'securityGroup',
    enforceGroupGate: true,
    allowedDomains: [],
};

function mockDb(over: {
    mappings?: Array<{ aadGroupId: string; role: any; priority: number }>;
    membership?: { id: string; role: any; customRoleId?: string; entraGateDeniedAt?: Date } | null;
    config?: unknown;
}): { db: EntraSyncDb; update: jest.Mock } {
    const update = jest.fn().mockResolvedValue({});
    const db: EntraSyncDb = {
        tenantIdentityProvider: {
            findFirst: jest.fn().mockResolvedValue(
                over.config === undefined ? null : { configJson: over.config },
            ),
        },
        tenantEntraGroupMapping: {
            findMany: jest.fn().mockResolvedValue(over.mappings ?? []),
        },
        tenantMembership: {
            findFirst: jest.fn().mockResolvedValue(
                over.membership ? { customRoleId: null, entraGateDeniedAt: null, ...over.membership } : null,
            ),
            update,
        },
    };
    return { db, update };
}

beforeEach(() => {
    mockAppend.mockClear();
    mockMetric.mockClear();
});

const base = { userId: 'u1', tenantId: 't1', aadGroups: ['g-1'] };

describe('syncEntraMembershipRole', () => {
    it('no-ops when the tenant has no mappings', async () => {
        const { db, update } = mockDb({ mappings: [] });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r).toEqual({ effectiveRole: null, changed: false, gateDenied: false });
        expect(update).not.toHaveBeenCalled();
        expect(mockMetric).toHaveBeenCalledWith({ outcome: 'no_mappings' });
    });

    it('OWNER is immune — never demoted or gate-denied even with a matching mapping', async () => {
        const { db, update } = mockDb({
            mappings: [{ aadGroupId: 'g-1', role: 'READER', priority: 0 }],
            membership: { id: 'm1', role: 'OWNER' },
            config: { ...validConfig, enforceGroupGate: true },
        });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r).toEqual({ effectiveRole: 'OWNER', changed: false, gateDenied: false });
        expect(update).not.toHaveBeenCalled();
        expect(mockMetric).toHaveBeenCalledWith({ outcome: 'owner_immune' });
    });

    it('denies via the gate when enforceGroupGate is on and no group matches', async () => {
        const { db, update } = mockDb({
            mappings: [{ aadGroupId: 'other', role: 'EDITOR', priority: 0 }],
            membership: { id: 'm1', role: 'READER' },
            config: { ...validConfig, enforceGroupGate: true },
        });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r.gateDenied).toBe(true);
        expect(update).toHaveBeenCalledWith({
            where: { id: 'm1' },
            data: { entraGateDeniedAt: expect.any(Date) },
        });
        expect(mockMetric).toHaveBeenCalledWith({ outcome: 'gate_denied' });
    });

    it('does not deny when the gate is off and nothing matches', async () => {
        const { db } = mockDb({
            mappings: [{ aadGroupId: 'other', role: 'EDITOR', priority: 0 }],
            membership: { id: 'm1', role: 'READER' },
            config: { ...validConfig, enforceGroupGate: false },
        });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r).toEqual({ effectiveRole: null, changed: false, gateDenied: false });
        expect(mockMetric).toHaveBeenCalledWith({ outcome: 'no_match' });
    });

    it('returns the mapped role but does not create a membership when none exists', async () => {
        const { db, update } = mockDb({
            mappings: [{ aadGroupId: 'g-1', role: 'EDITOR', priority: 0 }],
            membership: null,
        });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r).toEqual({ effectiveRole: 'EDITOR', changed: false, gateDenied: false });
        expect(update).not.toHaveBeenCalled();
        expect(mockMetric).toHaveBeenCalledWith({ outcome: 'no_membership' });
    });

    it('is a no-op write when the role already matches', async () => {
        const { db, update } = mockDb({
            mappings: [{ aadGroupId: 'g-1', role: 'EDITOR', priority: 0 }],
            membership: { id: 'm1', role: 'EDITOR' },
        });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r.changed).toBe(false);
        expect(update).not.toHaveBeenCalled();
        expect(mockMetric).toHaveBeenCalledWith({ outcome: 'unchanged' });
    });

    it('syncs + audits when the mapped role differs', async () => {
        const { db, update } = mockDb({
            mappings: [{ aadGroupId: 'g-1', role: 'ADMIN', priority: 0 }],
            membership: { id: 'm1', role: 'READER' },
        });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r).toEqual({ effectiveRole: 'ADMIN', changed: true, gateDenied: false });
        expect(update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { role: 'ADMIN' } });
        expect(mockMetric).toHaveBeenCalledWith({ outcome: 'synced' });
        expect(mockAppend).toHaveBeenCalledTimes(1);
        expect(mockAppend.mock.calls[0][0]).toMatchObject({
            action: 'MEMBER_ROLE_CHANGED',
            detailsJson: expect.objectContaining({ source: 'entra_group_sync' }),
        });
    });

    it('a committed role change survives an audit failure (sign-in not blocked)', async () => {
        mockAppend.mockRejectedValueOnce(new Error('audit down'));
        const { db, update } = mockDb({
            mappings: [{ aadGroupId: 'g-1', role: 'ADMIN', priority: 0 }],
            membership: { id: 'm1', role: 'READER' },
        });
        const r = await syncEntraMembershipRole(base, { db });
        expect(r.changed).toBe(true);
        expect(update).toHaveBeenCalled();
    });

    it('a match clears an earlier refusal', async () => {
        const { db, update } = mockDb({
            mappings: [{ aadGroupId: 'g-1', role: 'EDITOR', priority: 0 }],
            membership: { id: 'm1', role: 'EDITOR', entraGateDeniedAt: new Date() },
            config: { ...validConfig, enforceGroupGate: true },
        });
        await syncEntraMembershipRole(base, { db });
        expect(update).toHaveBeenCalledWith({ where: { id: 'm1' }, data: { entraGateDeniedAt: null } });
    });

    it('raising the role leaves the custom role; lowering it clears it', async () => {
        const run = async (from: string, to: string) => {
            const { db, update } = mockDb({
                mappings: [{ aadGroupId: 'g-1', role: to, priority: 0 }],
                membership: { id: 'm1', role: from, customRoleId: 'cr1' },
            });
            await syncEntraMembershipRole(base, { db });
            return update.mock.calls[0][0].data;
        };
        expect(await run('READER', 'EDITOR')).toEqual({ role: 'EDITOR' });
        expect(await run('EDITOR', 'READER')).toEqual({ role: 'READER', customRoleId: null });
    });
});
