/**
 * Who may try a current password, and how often — through the real handler and
 * the real limiter. Only the hash comparison and the breach lookup are doubles.
 */
import { NextRequest } from 'next/server';

jest.mock('@/lib/security/password-check', () => ({
    checkPasswordAgainstHIBP: jest.fn(async () => ({ breached: false })),
}));
const auth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => auth() }));
jest.mock('@/lib/auth/suspension', () => ({ isAccountSuspended: async () => false }));
const changePassword = jest.fn();
jest.mock('@/lib/auth/password-management', () => ({
    changePassword: (...a: unknown[]) => changePassword(...a),
}));

import { POST } from '@/app/api/auth/change-password/route';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

const RIGHT = 'the-current-one-is-long'; // pragma: allowlist secret -- test input, changePassword is mocked
const NEXT = 'correct-horse-battery-staple-42'; // pragma: allowlist secret -- test input

let ip = 0;
/** A new address every time: the count has to follow the person. */
function attempt(currentPassword: string, newPassword = NEXT) {
    ip += 1;
    return POST(
        new NextRequest('http://localhost/api/auth/change-password', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': `198.51.100.${ip}` },
            body: JSON.stringify({ currentPassword, newPassword }),
        }) as never,
        { params: Promise.resolve({}) } as never,
    );
}
const signedInAs = (id: string, extra: Record<string, unknown> = {}) =>
    auth.mockResolvedValue({ user: { id, mfaPending: false, mfaPendingTenantIds: [], ...extra } });

const mode = process.env.RATE_LIMIT_MODE;
beforeAll(() => { process.env.RATE_LIMIT_MODE = 'memory'; });
afterAll(() => {
    if (mode === undefined) delete process.env.RATE_LIMIT_MODE;
    else process.env.RATE_LIMIT_MODE = mode;
});
beforeEach(() => {
    changePassword.mockReset();
    changePassword.mockImplementation(async (_id: string, current: string) =>
        current === RIGHT ? { ok: true } : { ok: false, reason: 'wrong_password' });
});

describe('POST /api/auth/change-password', () => {
    it.each([
        ['session-wide', { mfaPending: true }],
        ['one farm of several', { mfaPendingTenantIds: ['farm-b'] }],
    ])('refuses while a second factor is owed: %s', async (_name, owed) => {
        signedInAs('cp-mfa', owed);
        const res = await attempt(RIGHT);
        expect(res.status).toBe(403);
        expect((await res.json()).error.code).toBe('MFA_REQUIRED');
        expect(changePassword).not.toHaveBeenCalled();

        signedInAs('cp-mfa'); // the control: the same person, once presented
        expect((await attempt(RIGHT)).status).toBe(200);
    });

    it('stops looking at the current password after the sign-in allowance, wherever it comes from', async () => {
        signedInAs('cp-guess');
        for (let i = 0; i < LOGIN_LIMIT.maxAttempts; i++) expect((await attempt('wrong')).status).toBe(400);
        const res = await attempt(RIGHT);
        expect(res.status).toBe(429);
        expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(changePassword).toHaveBeenCalledTimes(LOGIN_LIMIT.maxAttempts);

        signedInAs('cp-somebody-else');
        expect((await attempt(RIGHT)).status).toBe(200);
    });

    it('a success clears the count, and a refused NEW password never adds to it', async () => {
        signedInAs('cp-typo');
        for (let i = 0; i < LOGIN_LIMIT.maxAttempts; i++) expect((await attempt('wrong', 'short')).status).toBe(400);
        for (let i = 1; i < LOGIN_LIMIT.maxAttempts; i++) await attempt('wrong');
        expect((await attempt(RIGHT)).status).toBe(200);
        expect((await attempt('wrong')).status).toBe(400);
    });
});
