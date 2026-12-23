/**
 * Asking for another verification mail is counted on its own, and never
 * against the address's tries at signing in. Both limiters are real.
 */
import { NextRequest } from 'next/server';

const issueEmailVerification = jest.fn(async (..._a: unknown[]) => undefined);
jest.mock('@/lib/auth/email-verification', () => ({
    issueEmailVerification: (...a: unknown[]) => issueEmailVerification(...a),
}));
jest.mock('@/lib/prisma', () => {
    const client = { user: { findFirst: async () => ({ id: 'u1', emailVerified: null }) } };
    return { __esModule: true, default: client, prisma: client };
});

import { POST } from '@/app/api/auth/verify-email/resend/route';
import { checkCredentialsAttempt, CREDENTIALS_RATE_LIMIT } from '@/lib/auth/credential-rate-limit';
import {
    VERIFICATION_RESEND_ADDRESS_LIMIT,
    VERIFICATION_RESEND_LIMIT,
} from '@/lib/security/rate-limit';

const saved = { mode: process.env.RATE_LIMIT_MODE, on: process.env.RATE_LIMIT_ENABLED };
beforeAll(() => {
    process.env.RATE_LIMIT_MODE = 'memory';
    process.env.RATE_LIMIT_ENABLED = '1'; // the suite default bypasses limiters
});
afterAll(() => {
    for (const [key, value] of [['RATE_LIMIT_MODE', saved.mode], ['RATE_LIMIT_ENABLED', saved.on]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
});

const resend = (email: string, ip = '203.0.113.1') =>
    POST(new NextRequest('http://localhost/api/auth/verify-email/resend', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
        body: JSON.stringify({ email }),
    }));

it('stops sending after its own allowance, says the same thing, and leaves sign-in alone', async () => {
    const answers: string[] = [];
    for (let i = 0; i < 8; i++) {
        const res = await resend('farmer@example.test');
        answers.push(`${res.status} ${await res.text()}`);
    }
    expect(issueEmailVerification).toHaveBeenCalledTimes(VERIFICATION_RESEND_LIMIT.maxAttempts);
    expect(new Set(answers).size).toBe(1); // tripping it is not visible

    // Every one of the address's sign-in tries is still there…
    for (let i = 0; i < CREDENTIALS_RATE_LIMIT.maxAttempts; i++) {
        expect((await checkCredentialsAttempt('farmer@example.test')).ok).toBe(true);
    }
    // …and that limiter is live, or the loop above would prove nothing.
    expect((await checkCredentialsAttempt('farmer@example.test')).ok).toBe(false);
});

it('counts each address apart', async () => {
    issueEmailVerification.mockClear();
    await resend('somebody-else@example.test');
    expect(issueEmailVerification).toHaveBeenCalledTimes(1);
});

it('stops one network working through a list of mailboxes, and only that one', async () => {
    issueEmailVerification.mockClear();
    const limit = VERIFICATION_RESEND_ADDRESS_LIMIT.maxAttempts;
    for (let i = 0; i < limit; i++) {
        expect((await resend(`list-${i}@example.test`, '203.0.113.2')).status).toBe(200);
    }
    expect((await resend('one-more@example.test', '203.0.113.2')).status).toBe(429);
    expect(issueEmailVerification).toHaveBeenCalledTimes(limit);
    expect((await resend('one-more@example.test', '203.0.113.3')).status).toBe(200);
});
