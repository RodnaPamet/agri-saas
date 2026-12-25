/**
 * A security event whose audit row is lost says so.
 *
 * A failed MFA code and a revoked session are audited after the act, and the
 * act must stand when the audit fails, so each caller ignores the error. These
 * entities are fail-closed, and `logEvent` rethrew for them BEFORE reporting:
 * the row was gone with no log line and no count.
 */
const mockAppend = jest.fn();
jest.mock('@/lib/audit', () => ({ appendAuditEntry: (...args: unknown[]) => mockAppend(...args) }));

jest.mock('@/lib/prisma', () => ({
    prisma: {
        user: { update: jest.fn(async () => ({ id: 'user-1', sessionVersion: 2 })) },
        tenantMembership: {
            findUnique: jest.fn(async () => ({ status: 'ACTIVE' })),
            findMany: jest.fn(async () => [{ userId: 'user-2' }]),
        },
        userSession: { updateMany: jest.fn(async () => ({ count: 1 })) },
        userMfaEnrollment: {
            findUnique: jest.fn(async () => ({ id: 'enr-1', isVerified: true, secretEncrypted: 'x' })),
            update: jest.fn(async () => ({})),
        },
        $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    },
}));

const mockVerifyCode = jest.fn();
jest.mock('@/lib/security/totp-crypto', () => ({
    decryptTotpSecret: () => 's',
    verifyTotpCode: () => mockVerifyCode(),
}));

jest.mock('@/env', () => ({
    env: { AUTH_SECRET: 'test-auth-secret-32-chars-or-more-xx' }, // pragma: allowlist secret — placeholder
}));

import { verifyMfaChallenge } from '@/app-layer/usecases/mfa-challenge';
import { revokeAllTenantSessions, revokeUserSessions } from '@/app-layer/usecases/session-security';
import { logger } from '@/lib/observability/logger';
import * as metrics from '@/lib/observability/metrics';
import { makeRequestContext } from '../helpers/make-context';

const admin = makeRequestContext('ADMIN', { tenantId: 'tenant-1', userId: 'user-1' });

const ACTS: Array<[name: string, action: string, act: () => Promise<unknown>]> = [
    ['a wrong MFA code', 'MFA_CHALLENGE_FAILED', () => {
        mockVerifyCode.mockReturnValue(false);
        return verifyMfaChallenge('user-1', 'tenant-1', '000000', 2);
    }],
    ['a right MFA code', 'MFA_CHALLENGE_PASSED', () => {
        mockVerifyCode.mockReturnValue(true);
        return verifyMfaChallenge('user-1', 'tenant-1', '123456', 2);
    }],
    ['revoking a member\'s sessions', 'SESSIONS_REVOKED_FOR_USER', () => revokeUserSessions(admin, 'user-2')],
    ['revoking one\'s own sessions', 'CURRENT_SESSION_REVOKED', () => revokeUserSessions(admin)],
    ['revoking the whole farm\'s sessions', 'ALL_TENANT_SESSIONS_REVOKED', () => revokeAllTenantSessions(admin)],
];

describe('a lost audit row for a security event is reported', () => {
    let error: jest.SpyInstance;
    let counter: jest.SpyInstance;
    beforeEach(() => {
        mockAppend.mockReset();
        error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
        counter = jest.spyOn(metrics, 'recordAuditWriteFailure').mockImplementation(() => undefined);
    });
    afterEach(() => jest.restoreAllMocks());

    it.each(ACTS)('%s', async (_name, action, act) => {
        mockAppend.mockRejectedValue(new Error('pool exhausted'));

        // The act stands.
        await expect(act()).resolves.toBeTruthy();

        expect(mockAppend).toHaveBeenCalledTimes(1);
        expect(error).toHaveBeenCalledWith(
            'audit.write_failed',
            expect.objectContaining({ stage: 'log-event-standalone', operation: action, tenantId: 'tenant-1' }),
        );
        expect(counter).toHaveBeenCalledWith(expect.objectContaining({ action }));
    });

    it('and nothing is reported when the row is written', async () => {
        mockAppend.mockResolvedValue({ id: 'a', entryHash: 'h', previousHash: null });
        for (const [, , act] of ACTS) await act();
        expect(mockAppend).toHaveBeenCalledTimes(ACTS.length);
        expect(error).not.toHaveBeenCalled();
        expect(counter).not.toHaveBeenCalled();
    });
});
