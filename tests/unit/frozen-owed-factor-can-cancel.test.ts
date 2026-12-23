/**
 * #3792 item 16 — the whole way out for a person who is FROZEN (deletion
 * pending) and whose farm REQUIRES a second factor.
 *
 * Three real routes, in order, through the real `withApiErrorHandling` (and so
 * the real deletion freeze):
 *
 *   1. `DELETE /api/account/deletion` → 403 `MFA_REQUIRED`: the session owes a
 *      factor, and `getUserCtx` refuses it.
 *   2. `POST /api/t/acme/security/mfa/challenge/verify` → 200: presenting the
 *      code is a farm-path POST, and the freeze must let it through.
 *   3. `DELETE /api/account/deletion` again → 200, and the erasure is cancelled.
 *
 * Doubles: the session (whose `mfaPending` clears once the code is accepted,
 * which is what the `jwt` callback does on the next read), the TOTP check and
 * the erasure usecase. Before item 16, step 2 answered
 * `ACCOUNT_DELETION_PENDING` and the person could never reach step 3.
 */
import { NextRequest } from 'next/server';

beforeEach(() => {
    process.env.RATE_LIMIT_ENABLED = '0';
});

let factorPresented = false;
const auth = jest.fn(async () => ({
    user: {
        id: 'u-frozen',
        email: 'farmer@example.com',
        tenantId: 't-acme',
        userSessionId: 's-frozen',
        mfaPending: !factorPresented,
        mfaPendingTenantIds: factorPresented ? [] : ['t-acme'],
    },
}));
jest.mock('@/auth', () => ({ auth: () => auth() }));

// The freeze reads the caller from the request token, not from `auth()`.
jest.mock('next-auth/jwt', () => ({
    getToken: jest.fn(async () => ({ sub: 'u-frozen', userId: 'u-frozen' })),
}));

const isDeletionPending = jest.fn(async () => true);
jest.mock('@/lib/auth/deletion-pending', () => ({
    isDeletionPending: (...a: unknown[]) => isDeletionPending(...(a as [])),
    invalidateDeletionPendingCache: jest.fn(),
    DELETION_PENDING_CACHE_TTL: 30,
}));

jest.mock('@/lib/auth/suspension', () => ({
    ...jest.requireActual('@/lib/auth/suspension'),
    isAccountSuspended: jest.fn(async () => false),
}));

jest.mock('@/lib/security/rate-limit-middleware', () => ({
    ...jest.requireActual('@/lib/security/rate-limit-middleware'),
    checkRateLimitDistributed: jest.fn(async () => ({ allowed: true, remaining: 4, retryAfterMs: 0 })),
    resetRateLimitDistributed: jest.fn(async () => undefined),
}));

const verifyMfaChallenge = jest.fn(async () => {
    return { success: true, message: 'ok', enrollmentId: 'e-acme' };
});

// The code is recorded on the caller's session (#3766); that is what clears it.
const recordSecondFactor = jest.fn(async () => {
    factorPresented = true;
    return true;
});
jest.mock('@/lib/security/session-tracker', () => ({
    ...jest.requireActual('@/lib/security/session-tracker'),
    recordSecondFactor: (...a: unknown[]) => recordSecondFactor(...(a as [])),
}));
jest.mock('@/app-layer/usecases/mfa-challenge', () => ({
    resolveChallengeTenantId: jest.fn(async () => 't-acme'),
    verifyMfaChallenge: (...a: unknown[]) => verifyMfaChallenge(...(a as [])),
}));

const cancelAccountDeletion = jest.fn(async () => ({ applied: true, wasRequested: true }));
jest.mock('@/app-layer/usecases/account-erasure', () => ({
    ...jest.requireActual('@/app-layer/usecases/account-erasure'),
    cancelAccountDeletion: (...a: unknown[]) => cancelAccountDeletion(...(a as [])),
}));

import { withApiErrorHandling } from '@/lib/errors/api';
import { DELETE as CANCEL } from '@/app/api/account/deletion/route';
import { POST as VERIFY } from '@/app/api/t/[tenantSlug]/security/mfa/challenge/verify/route';

const headers = { 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/json' };

function cancel() {
    return CANCEL(
        new NextRequest('https://app.agrent.bg/api/account/deletion', { method: 'DELETE', headers }),
        { params: Promise.resolve({}) },
    );
}

function verify() {
    return VERIFY(
        new NextRequest('https://app.agrent.bg/api/t/acme/security/mfa/challenge/verify', {
            method: 'POST',
            headers,
            body: JSON.stringify({ code: '123456' }),
        }),
        { params: Promise.resolve({ tenantSlug: 'acme' }) },
    );
}

describe('frozen, owing a farm’s factor: verify, then cancel', () => {
    it('reaches the cancel', async () => {
        factorPresented = false;

        const first = await cancel();
        expect(first.status).toBe(403);
        expect(((await first.json()) as { error?: { code?: string } }).error?.code).toBe('MFA_REQUIRED');
        expect(cancelAccountDeletion).not.toHaveBeenCalled();

        const presented = await verify();
        // THE STEP item 16 opens: before it, this was ACCOUNT_DELETION_PENDING.
        expect(presented.status).toBe(200);
        expect(verifyMfaChallenge).toHaveBeenCalled();
        expect(recordSecondFactor).toHaveBeenCalledWith({ sessionId: 's-frozen', userId: 'u-frozen', enrollmentId: 'e-acme' });

        const second = await cancel();
        expect(second.status).toBe(200);
        expect(cancelAccountDeletion).toHaveBeenCalledWith('u-frozen');
    });

    it('the freeze is live in this harness — an ordinary farm mutation is refused', async () => {
        // Control. Both routes above are EXEMPT, so the freeze never consults
        // `isDeletionPending` for them; without this a harness where the freeze
        // never ran would pass the flow just as well.
        const handler = withApiErrorHandling(async () => new Response('{"ok":true}', { status: 200 }));
        const res = await handler(
            new NextRequest('https://app.agrent.bg/api/t/acme/journal', { method: 'POST', headers }),
            { params: Promise.resolve({}) },
        );
        expect(res.status).toBe(403);
        expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe('ACCOUNT_DELETION_PENDING');
        expect(isDeletionPending).toHaveBeenCalledWith('u-frozen');
    });
});
