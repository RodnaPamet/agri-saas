/**
 * Unit tests for src/app-layer/usecases/session-security.ts
 *
 * Wave 4 of GAP-02. Revocation stamps `revokedAt` on every live
 * `UserSession` row and increments `User.sessionVersion`. A regression here
 * breaks the only mechanism we have to force-logout a compromised user; that
 * it reaches a phone is executed by
 * `tests/integration/session-revocation-reaches-native.test.ts`.
 *
 * Behaviours protected:
 *   1. revokeUserSessions: self-revoke is always allowed (no admin
 *      check); revoking ANOTHER user requires canAdmin AND the target
 *      must share the caller's tenant.
 *   2. The membership lookup keys on `tenantId_userId` — a refactor
 *      that lookups by `userId` alone would let admin in tenant A
 *      revoke admin in tenant B.
 *   3. revokeAllTenantSessions is canAdmin-only and, like revoking one
 *      other person, never moves `sessionVersion` — that counter is
 *      platform-wide. `tests/integration/farm-session-revocation.test.ts`
 *      executes which rows end.
 *   4. Audit emit is best-effort (failure NEVER blocks the revoke).
 *   5. getUserSessionVersion returns 0 when the user row is absent
 *      (safe default — auth callback treats this as "no session has
 *      ever been issued for this user").
 */

jest.mock('@/lib/prisma', () => ({
    prisma: {
        user: {
            findUnique: jest.fn(),
            update: jest.fn(),
            updateMany: jest.fn(),
        },
        tenantMembership: {
            findUnique: jest.fn(),
            findMany: jest.fn(),
        },
        userSession: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    },
}));

jest.mock('../../../src/app-layer/events/audit', () => ({
    logEventStandalone: jest.fn().mockResolvedValue(undefined),
}));

import {
    revokeUserSessions,
    revokeCurrentSession,
    revokeAllTenantSessions,
    getUserSessionVersion,
} from '@/app-layer/usecases/session-security';
import { prisma } from '@/lib/prisma';
import { logEventStandalone } from '@/app-layer/events/audit';
import { makeRequestContext } from '../../helpers/make-context';

const mockUserFindUnique = prisma.user.findUnique as jest.MockedFunction<typeof prisma.user.findUnique>;
const mockUserUpdate = prisma.user.update as jest.MockedFunction<typeof prisma.user.update>;
const mockUserUpdateMany = prisma.user.updateMany as jest.MockedFunction<typeof prisma.user.updateMany>;
const mockMembershipFindUnique = prisma.tenantMembership.findUnique as jest.MockedFunction<typeof prisma.tenantMembership.findUnique>;
const mockMembershipFindMany = prisma.tenantMembership.findMany as jest.MockedFunction<typeof prisma.tenantMembership.findMany>;
const mockSessionUpdateMany = prisma.userSession.updateMany as jest.MockedFunction<typeof prisma.userSession.updateMany>;
const mockLog = logEventStandalone as jest.MockedFunction<typeof logEventStandalone>;

beforeEach(() => {
    jest.clearAllMocks();
    mockUserUpdate.mockResolvedValue({ id: 'user-1', sessionVersion: 2 } as never);
    mockMembershipFindMany.mockResolvedValue([] as never);
    mockSessionUpdateMany.mockResolvedValue({ count: 1 } as never);
});

describe('revokeUserSessions — self vs other', () => {
    it('allows self-revoke without admin check (no canAdmin required)', async () => {
        const ctx = makeRequestContext('READER'); // even READER can self-revoke

        await revokeUserSessions(ctx, ctx.userId);

        // Regression: a refactor that tightened the gate to canAdmin
        // for ALL revokes would prevent users from logging themselves
        // out — the absolute baseline session-security practice.
        expect(mockMembershipFindUnique).not.toHaveBeenCalled();
        expect(mockUserUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: ctx.userId },
                data: { sessionVersion: { increment: 1 } },
            }),
        );
    });

    it('rejects EDITOR revoking ANOTHER user (canAdmin required for cross-user revoke)', async () => {
        await expect(
            revokeUserSessions(makeRequestContext('EDITOR'), 'other-user'),
        ).rejects.toThrow(/Only admins/);
    });

    it('rejects ADMIN when target is NOT a member of the same tenant', async () => {
        mockMembershipFindUnique.mockResolvedValueOnce(null);

        await expect(
            revokeUserSessions(
                makeRequestContext('ADMIN', { tenantId: 'tenant-A' }),
                'tenant-B-user',
            ),
        ).rejects.toThrow(/not a member/);
        // Regression: a refactor that dropped the membership check
        // would let admin in A revoke admin in B's sessions — a
        // cross-tenant denial-of-service vector.
    });

    it('looks up membership keyed on tenantId_userId (composite, not userId alone)', async () => {
        mockMembershipFindUnique.mockResolvedValueOnce({
            id: 'm1', tenantId: 'tenant-1', userId: 'other', status: 'ACTIVE',
        } as never);

        await revokeUserSessions(makeRequestContext('ADMIN'), 'other');

        expect(mockMembershipFindUnique).toHaveBeenCalledWith({
            where: {
                tenantId_userId: { tenantId: 'tenant-1', userId: 'other' },
            },
        });
        expect(mockUserUpdate).not.toHaveBeenCalled();
    });

    it.each(['REMOVED', 'DEACTIVATED'])(
        '#3214 — REFUSES a %s member: they are no longer this farm’s to sign out',
        async (status) => {
            mockMembershipFindUnique.mockResolvedValueOnce({
                id: 'm1', tenantId: 'tenant-1', userId: 'former', status,
            } as never);

            await expect(revokeUserSessions(makeRequestContext('ADMIN'), 'former'))
                .rejects.toMatchObject({ code: 'TARGET_USER_NOT_IN_TENANT' });
        },
    );

    it('audit emit is best-effort — revoke succeeds even if the audit throws', async () => {
        mockLog.mockRejectedValueOnce(new Error('audit-chain-down'));

        const result = await revokeUserSessions(makeRequestContext('READER'));

        expect(result.newSessionVersion).toBe(2);
        // Regression: a refactor that let audit failure abort the revoke
        // would leave a compromised user with active sessions during
        // an audit-chain outage — the WORST possible window for this.
    });
});

describe('revokeCurrentSession', () => {
    it('delegates to revokeUserSessions with the caller userId', async () => {
        const ctx = makeRequestContext('EDITOR');

        const result = await revokeCurrentSession(ctx);

        expect(mockUserUpdate).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: ctx.userId } }),
        );
        expect(result.userId).toBe('user-1');
    });
});

describe('revokeAllTenantSessions', () => {
    it('rejects EDITOR (admin-only)', async () => {
        await expect(
            revokeAllTenantSessions(makeRequestContext('EDITOR')),
        ).rejects.toThrow(/Only admins/);
    });

    it('returns {usersAffected: 0} when the tenant has no memberships', async () => {
        mockMembershipFindMany.mockResolvedValueOnce([] as never);

        const result = await revokeAllTenantSessions(makeRequestContext('ADMIN'));

        expect(result.usersAffected).toBe(0);
        expect(mockSessionUpdateMany).not.toHaveBeenCalled();
    });

    it('acts on every member of the tenant without moving sessionVersion', async () => {
        mockMembershipFindMany.mockResolvedValueOnce([
            { userId: 'u1' }, { userId: 'u2' }, { userId: 'u3' },
        ] as never);
        mockSessionUpdateMany.mockResolvedValueOnce({ count: 5 } as never);

        const result = await revokeAllTenantSessions(makeRequestContext('ADMIN'));

        expect(mockUserUpdateMany).not.toHaveBeenCalled();
        expect(result).toEqual({ usersAffected: 3, sessionsRevoked: 5 });
        // #3214: ACTIVE members only — a former member's other farms are not
        // this farm's to sign out.
        expect(mockMembershipFindMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { tenantId: 'tenant-1', status: 'ACTIVE' },
        }));
    });
});

describe('getUserSessionVersion', () => {
    it('returns sessionVersion from the User row', async () => {
        mockUserFindUnique.mockResolvedValueOnce({ sessionVersion: 7 } as never);
        const v = await getUserSessionVersion('u1');
        expect(v).toBe(7);
    });

    it('returns 0 when the user row is missing (safe default)', async () => {
        mockUserFindUnique.mockResolvedValueOnce(null);
        const v = await getUserSessionVersion('missing');
        // Regression: returning undefined would force the auth callback's
        // strict-equality compare to fail and force-logout every JWT
        // for that userId — a real cascade if the user row is mid-delete.
        expect(v).toBe(0);
    });
});
