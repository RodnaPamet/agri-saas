/**
 * POST /api/auth/verify-email/resend   body: { email: string }
 *
 * Re-issue an email verification link. Always returns 200 + an
 * empty-ish success payload regardless of whether:
 *   - the email is actually registered
 *   - the account is already verified
 *   - the mailbox's own rate limit is tripped
 *   - the mailer itself errored
 *
 * That uniform response is deliberate: any variation in status code,
 * body, or latency would leak whether a given address is registered. The
 * lookup and the mail therefore run after the response.
 *
 * Per-mailbox rate limiting still runs, so this cannot be used to flood
 * a third party with mail. A second count, on the caller's network address,
 * stops one caller working through a list of mailboxes. That one answers 429:
 * it is decided before the body is read, so it says nothing about a mailbox.
 *
 * The mailbox count is this route's own: the route takes no
 * credential, so sharing the sign-in allowance let a request for mail use
 * up the owner's tries at their password.
 */

import { NextResponse, type NextRequest } from 'next/server';

import prisma from '@/lib/prisma';
import { runAfterResponse } from '@/lib/http/run-after-response';
import { passwordAccountsClosed } from '@/lib/auth/password-accounts';
import { issueEmailVerification } from '@/lib/auth/email-verification';
import { hashForLookup, hashForLookupCandidates } from '@/lib/security/encryption';
import { logger } from '@/lib/observability/logger';
import {
    VERIFICATION_RESEND_ADDRESS_LIMIT,
    VERIFICATION_RESEND_LIMIT,
} from '@/lib/security/rate-limit';
import {
    checkRateLimitDistributed,
    enforceRateLimit,
    isRateLimitBypassed,
} from '@/lib/security/rate-limit-middleware';

interface ResendBody {
    email?: string;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
    if (!isRateLimitBypassed()) {
        const { response } = await enforceRateLimit(req, {
            scope: 'verify-resend-address',
            config: VERIFICATION_RESEND_ADDRESS_LIMIT,
        });
        if (response) return response;
    }

    const body: ResendBody = await req.json().catch(() => ({}));
    const email = (body.email ?? '').trim().toLowerCase();

    // Uniform no-op response shape — this is what the client always sees.
    const uniformOk = NextResponse.json(
        { ok: true, message: 'If that account exists, a verification email has been sent.' },
        { status: 200 },
    );

    // That mail leads to choosing a password, which nobody can do while
    // passwords are closed (OD71). The answer stays the same.
    if (!email || passwordAccountsClosed()) return uniformOk;

    // Keyed on the lookup hash, never the address: a counter store is not
    // somewhere to keep a list of who has an account.
    const rl = isRateLimitBypassed()
        ? null
        : await checkRateLimitDistributed(
            `verify-resend:${hashForLookup(email)}`,
            VERIFICATION_RESEND_LIMIT,
        );
    if (rl && !rl.allowed) {
        logger.warn('verification resend rate-limited', {
            component: 'auth',
            event: 'verification_resend_rate_limited',
            retryAfterSeconds: Math.ceil(rl.retryAfterMs / 1000),
        });
        return uniformOk;
    }

    runAfterResponse('verification-resend', async () => {
        const user = await prisma.user.findFirst({
            where: { emailHash: { in: hashForLookupCandidates(email) } },
            select: { id: true, emailVerified: true },
        });
        if (!user) return;            // Unknown email
        if (user.emailVerified) return; // Already verified — no need to re-issue

        // `flow: 'resend'` threads through to the OTel metric so
        // operators can pivot the verification-mail failure-rate
        // dashboard between first-signup and resend traffic.
        await issueEmailVerification(email, {
            userId: user.id,
            flow: 'resend',
        });
    });

    return uniformOk;
}
