/**
 * Two routes answer before they know whether the address is registered.
 *
 * Both already returned one body for every outcome. They still awaited the
 * mail, which only a registered address causes, so the wait told the caller
 * what the body did not. Asserted by never letting the mail finish: a handler
 * that awaits it cannot resolve.
 */
import { NextRequest } from 'next/server';

const mockIssueReset = jest.fn();
jest.mock('@/lib/auth/password-management', () => ({
    issuePasswordReset: (...a: unknown[]) => mockIssueReset(...a),
}));

const mockIssueVerification = jest.fn();
jest.mock('@/lib/auth/email-verification', () => ({
    issueEmailVerification: (...a: unknown[]) => mockIssueVerification(...a),
}));

const mockAttempt = jest.fn();
jest.mock('@/lib/security/rate-limit-middleware', () => ({
    ...jest.requireActual('@/lib/security/rate-limit-middleware'),
    isRateLimitBypassed: () => false,
    checkRateLimitDistributed: (...a: unknown[]) => mockAttempt(...a),
}));

const mockFindFirst = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = { user: { findFirst: (...a: unknown[]) => mockFindFirst(...a) } };
    return { __esModule: true, default: client, prisma: client };
});

const mockWarn = jest.fn();
jest.mock('@/lib/observability/logger', () => {
    const actual = jest.requireActual('@/lib/observability/logger');
    return { ...actual, logger: { ...actual.logger, warn: (...a: unknown[]) => mockWarn(...a) } };
});

import { POST as forgotPassword } from '@/app/api/auth/forgot-password/route';
import { POST as resend } from '@/app/api/auth/verify-email/resend/route';

const EMAIL = 'someone@example.test';
const never = () => new Promise<never>(() => undefined);
const settle = () => new Promise((r) => setTimeout(r, 20));

const request = (path: string) =>
    new NextRequest(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: EMAIL }),
    });

/** The response, or `'still waiting'` when the handler is blocked on the mail. */
const answer = (p: Promise<Response>) =>
    Promise.race([p, new Promise<string>((r) => setTimeout(() => r('still waiting'), 1_000))]);

const callForgot = () => answer(forgotPassword(request('/api/auth/forgot-password') as never, {} as never));
const callResend = () => answer(resend(request('/api/auth/verify-email/resend')));

beforeEach(() => {
    for (const m of [mockIssueReset, mockIssueVerification, mockAttempt, mockFindFirst, mockWarn]) m.mockReset();
    mockAttempt.mockResolvedValue({ allowed: true });
});

describe('forgot-password', () => {
    it('answers while the reset is still being issued, and does issue it', async () => {
        mockIssueReset.mockImplementation(never);
        const res = await callForgot();
        expect(res).toMatchObject({ status: 200 });
        await settle();
        // The control: answering first must not mean never sending.
        expect(mockIssueReset).toHaveBeenCalledWith(EMAIL, expect.anything());
    });

    it('a failure to issue is logged, not thrown at the process', async () => {
        mockIssueReset.mockRejectedValue(new Error('db down'));
        expect(await callForgot()).toMatchObject({ status: 200 });
        await settle();
        expect(mockWarn).toHaveBeenCalledWith(
            'deferred work failed',
            expect.objectContaining({ task: 'password-reset-issue' }),
        );
    });
});

describe('verify-email/resend', () => {
    it('answers before it has looked the address up', async () => {
        mockFindFirst.mockImplementation(never);
        expect(await callResend()).toMatchObject({ status: 200 });
    });

    it('answers while the mail is going out, and does send it', async () => {
        mockFindFirst.mockResolvedValue({ id: 'u-1', emailVerified: null });
        mockIssueVerification.mockImplementation(never);
        expect(await callResend()).toMatchObject({ status: 200 });
        await settle();
        expect(mockIssueVerification).toHaveBeenCalledWith(EMAIL, { userId: 'u-1', flow: 'resend' });
    });

    it('a tripped limit still sends nothing', async () => {
        mockAttempt.mockResolvedValue({ allowed: false, retryAfterMs: 5_000 });
        expect(await callResend()).toMatchObject({ status: 200 });
        await settle();
        expect(mockAttempt).toHaveBeenCalled();
        expect(mockFindFirst).not.toHaveBeenCalled();
    });
});
