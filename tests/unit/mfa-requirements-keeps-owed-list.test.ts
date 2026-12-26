/**
 * #3798 — once the farms owing a code are known, a failed follow-up read must
 * not lose them.
 *
 * The settings and enrolment reads decide WHICH farms owe; the Entra gate
 * stamps and the owing farm's slug only refine that answer. If either refining
 * read fails, the owed list (and `failClosed`) stand: nobody is treated as held,
 * and there is simply no slug to send a person page to.
 */
const settingsFindMany = jest.fn();
const enrollmentFindMany = jest.fn();
const membershipFindMany = jest.fn();
const tenantFindUnique = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = {
        tenantSecuritySettings: { findMany: (...a: unknown[]) => settingsFindMany(...a) },
        userMfaEnrollment: { findMany: (...a: unknown[]) => enrollmentFindMany(...a) },
        tenantMembership: { findMany: (...a: unknown[]) => membershipFindMany(...a) },
        tenant: { findUnique: (...a: unknown[]) => tenantFindUnique(...a) },
    };
    return { __esModule: true, default: client, prisma: client };
});
const farmsHeldByEntraGate = jest.fn();
jest.mock('@/lib/auth/entra-gate', () => ({
    farmsHeldByEntraGate: (...a: unknown[]) => farmsHeldByEntraGate(...a),
}));

import { NO_FACTORS, resolveMfaRequirementsForTenants } from '@/lib/auth/mfa-requirement';

const run = () => resolveMfaRequirementsForTenants({ userId: 'u-1', factors: NO_FACTORS });

beforeEach(() => {
    for (const m of [settingsFindMany, enrollmentFindMany, membershipFindMany, tenantFindUnique, farmsHeldByEntraGate]) {
        m.mockReset();
    }
    settingsFindMany.mockResolvedValue([
        { tenantId: 't-a', mfaPolicy: 'REQUIRED', mfaFailClosed: true },
        { tenantId: 't-b', mfaPolicy: 'REQUIRED', mfaFailClosed: false },
    ]);
    enrollmentFindMany.mockResolvedValue([]);
    membershipFindMany.mockResolvedValue([]);
    tenantFindUnique.mockResolvedValue({ slug: 'farm-a' });
    farmsHeldByEntraGate.mockResolvedValue(new Set());
});

it('control: every read answers', async () => {
    await expect(run()).resolves.toEqual({
        pendingTenantIds: ['t-a', 't-b'],
        owedTenantIds: ['t-a', 't-b'],
        owingSlug: 'farm-a',
        failClosed: true,
        dependencyFailure: false,
    });
});

it('a failed slug read keeps the owed list and failClosed; only the slug is lost', async () => {
    tenantFindUnique.mockRejectedValue(new Error('down'));
    await expect(run()).resolves.toEqual({
        pendingTenantIds: ['t-a', 't-b'],
        owedTenantIds: ['t-a', 't-b'],
        owingSlug: null,
        failClosed: true,
        dependencyFailure: false,
    });
});

it.each([
    ['the gate-stamp read', () => membershipFindMany.mockRejectedValue(new Error('down'))],
    ['the gate-config read', () => {
        membershipFindMany.mockResolvedValue([{ tenantId: 't-a', role: 'EDITOR', entraGateDeniedAt: new Date() }]);
        farmsHeldByEntraGate.mockRejectedValue(new Error('down'));
    }],
])('a failed %s treats nobody as held', async (_label, arrange) => {
    arrange();
    await expect(run()).resolves.toMatchObject({
        pendingTenantIds: ['t-a', 't-b'],
        owedTenantIds: ['t-a', 't-b'],
        owingSlug: 'farm-a',
        failClosed: true,
        dependencyFailure: false,
    });
});

it('a held farm leaves the pending list and stays on the owed list', async () => {
    membershipFindMany.mockResolvedValue([{ tenantId: 't-a', role: 'EDITOR', entraGateDeniedAt: new Date() }]);
    farmsHeldByEntraGate.mockResolvedValue(new Set(['t-a']));
    tenantFindUnique.mockResolvedValue({ slug: 'farm-b' });
    await expect(run()).resolves.toMatchObject({
        pendingTenantIds: ['t-b'],
        owedTenantIds: ['t-a', 't-b'],
        owingSlug: 'farm-b',
    });
    expect(tenantFindUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 't-b' } }));
});

it('a failed settings read is a check that did not complete', async () => {
    settingsFindMany.mockRejectedValue(new Error('down'));
    await expect(run()).resolves.toMatchObject({ dependencyFailure: true, pendingTenantIds: [] });
});
