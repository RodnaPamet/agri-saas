import { NextRequest } from 'next/server';
import { auth } from '@/auth';
import { VerifyMfaInput } from '@/app-layer/schemas/mfa.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { MFA_VERIFY_LIMIT } from '@/lib/security/rate-limit';
import {
    checkRateLimitDistributed,
    resetRateLimitDistributed,
} from '@/lib/security/rate-limit-middleware';
import { resolveChallengeTenantId, verifyMfaChallenge } from '@/app-layer/usecases/mfa-challenge';
import { recordSecondFactor } from '@/lib/security/session-tracker';
import { env } from '@/env';
import { jsonResponse } from '@/lib/api-response';

/** This session cannot hold the answer; a fresh sign-in can. */
function signInAgain() {
    return jsonResponse({ success: false, error: 'session_not_tracked' }, { status: 401 });
}

/**
 * POST /api/t/[tenantSlug]/security/mfa/challenge/verify
 *
 * Verifies a TOTP code during the MFA challenge (login flow).
 * On success, records the factor on the CALLER'S session (web cookie or phone
 * bearer), which is what the next claim read clears `mfaPending` from.
 *
 * Rate limited: 5 attempts per 15 min, 5 min lockout.
 *
 * Body: { code: "123456" }
 */
export const POST = withApiErrorHandling(async (
    req: NextRequest,
    { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
) => {
    const { tenantSlug } = await paramsPromise;
    // Get current session
    // DELIBERATELY the raw `auth()`, and the one route under `src/app/api`
    // that still is. Owner ruling on #1652: this is part of SIGN-IN, so
    // refusing a suspended account here surfaces as a failure at the MFA step
    // and reads as "your code is wrong" rather than "your account is
    // suspended". Better to let the challenge succeed and refuse at the first
    // real request, which carries the sentence that explains it.
    //
    // `tests/guards/api-routes-resolve-sessions-through-the-gate.test.ts` holds
    // the direct-`auth()` count at zero and carries this file as its single
    // allowlist entry with that reason. Migrating it to
    // `authRefusingSuspended` is a product change, not a cleanup.
    const session = await auth();
    if (!session?.user?.id) {
        return jsonResponse({ error: 'Not authenticated' }, { status: 401 });
    }

    const userId = session.user.id;

    // The farm IN THE URL, not the session's primary one (#3186). Enrolments
    // and the pending list are per (user, farm), but this read
    // `session.user.tenantId` — so a person whose primary farm has no policy
    // and whose other farm REQUIRES a factor could never clear the other one:
    // every correct code was checked against, and stamped on, the wrong farm.
    // An ACTIVE membership is required, so the slug cannot name a farm the
    // caller does not belong to.
    const tenantId = await resolveChallengeTenantId(userId, tenantSlug);
    if (!tenantId) {
        return jsonResponse({ error: 'No tenant context' }, { status: 400 });
    }

    // The factor is recorded on the session's row. A session with none (its row
    // could not be written at sign-in, or it predates session tracking) has
    // nowhere to keep the answer, so a correct code would leave it held: ask
    // for a new sign-in before spending the person's code.
    const sessionId = session.user.userSessionId;
    if (!sessionId) return signInAgain();

    // ── Rate Limit Check ────────────────────────────────────────────
    const rateLimitKey = `mfa-challenge:${userId}`;
    const rateCheck = await checkRateLimitDistributed(rateLimitKey, MFA_VERIFY_LIMIT);

    if (!rateCheck.allowed) {
        const retrySeconds = Math.ceil(rateCheck.retryAfterMs / 1000);
        return jsonResponse(
            {
                success: false,
                error: `Too many verification attempts. Please try again in ${retrySeconds} seconds.`,
                retryAfterMs: rateCheck.retryAfterMs,
            },
            { status: 429 },
        );
    }

    // Parse body
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return jsonResponse({ error: 'Invalid request' }, { status: 400 });
    }

    const parsed = VerifyMfaInput.safeParse(body);
    if (!parsed.success) {
        return jsonResponse(
            { error: 'Invalid code format' },
            { status: 400 },
        );
    }

    // Delegate to usecase
    const result = await verifyMfaChallenge(userId, tenantId, parsed.data.code, rateCheck.remaining);

    if (!result.success) {
        return jsonResponse({
            success: false,
            error: result.message,
            remaining: result.remaining,
        });
    }

    if (
        !result.enrollmentId
        || !(await recordSecondFactor({ sessionId, userId, enrollmentId: result.enrollmentId }))
    ) {
        return signInAgain();
    }

    // Reset rate limit on success
    await resetRateLimitDistributed(rateLimitKey);

    const response = jsonResponse({
        success: true,
        message: result.message,
    });

    // Set mfa-cleared cookie for JWT callback to detect
    response.cookies.set('mfa-cleared', userId, {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
        maxAge: 300,
        secure: env.NODE_ENV === 'production',
    });

    return response;
});
