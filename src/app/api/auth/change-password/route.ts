/**
 * POST /api/auth/change-password   body: { currentPassword, newPassword }
 *
 * Authenticated password change. Requires a live session; verifies the
 * current password, validates the new one (length policy + HIBP breach
 * screening — Epic A.3 / E.4), swaps the stored hash, and revokes every
 * session for the account.
 *
 * That includes the caller's OWN session — so the response carries
 * `reauthRequired: true` and the UI redirects to sign-in. A password
 * change should never leave a stale session alive anywhere.
 *
 * Two things stand between a session and a new password besides knowing the
 * current one. A session that still owes any farm its second factor is refused
 * with `MFA_REQUIRED`: this path resolves its own session, so the per-farm gate
 * never sees it. And guesses at `currentPassword` are counted per PERSON at the
 * sign-in rate, because the default mutation tier is per (IP, person) and far
 * looser than the login door asking the same question.
 */
import { z } from 'zod';

import { authRefusingSuspended } from '@/lib/auth/session-gate';
import { assertNotSsoSession } from '@/lib/auth/sso-session-origin';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedForbidden } from '@/lib/errors/types';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import {
    validatePasswordPolicy,
    describePasswordPolicyFailure,
} from '@/lib/auth/passwords';
import { checkPasswordAgainstHIBP } from '@/lib/security/password-check';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';
import {
    buildTooManyRequestsResponse,
    checkRateLimitDistributed,
    resetRateLimitDistributed,
} from '@/lib/security/rate-limit-middleware';
import { changePassword } from '@/lib/auth/password-management';
// Declared ONCE in `@/lib/schemas` so this parse and the OpenAPI entry
// cannot drift — `request-body-declared-once` (#1555), cap zero.
import { ChangePasswordSchema } from '@/lib/schemas';

export const POST = withApiErrorHandling(
    withValidatedBody(ChangePasswordSchema, async (req, _ctx, body) => {
        // #1652: the suspension check lives in `getSessionOrThrow`, which this
        // route does not reach — it resolved its own session with `auth()`.
        const session = await authRefusingSuspended();
        if (!session?.user) {
            return jsonResponse({ error: 'Unauthorized' }, { status: 401 });
        }

        if (session.user.mfaPending || (session.user.mfaPendingTenantIds?.length ?? 0) > 0) {
            throw codedForbidden('MFA_REQUIRED', 'MFA verification required.');
        }
        await assertNotSsoSession(session.user.userSessionId);

        if (body.newPassword === body.currentPassword) {
            return jsonResponse(
                {
                    error:
                        'Your new password must be different from your current password.',
                },
                { status: 400 },
            );
        }

        // ── New-password policy (length floor/ceiling) ──
        const policy = validatePasswordPolicy(body.newPassword);
        if (!policy.ok) {
            return jsonResponse(
                { error: describePasswordPolicyFailure(policy.reason) },
                { status: 400 },
            );
        }

        // ── Breached-password screening (fails open on a HIBP outage) ──
        const hibp = await checkPasswordAgainstHIBP(body.newPassword);
        if (hibp.breached) {
            return jsonResponse(
                {
                    error:
                        'This password appears in known data breaches. Please choose a different password.',
                },
                { status: 400 },
            );
        }

        // Counted here rather than at the top, so a new password the policy or
        // the breach screen refused does not cost a try at the current one.
        const limitKey = `change-password:${session.user.id}`;
        const limit = await checkRateLimitDistributed(limitKey, LOGIN_LIMIT);
        if (!limit.allowed) {
            return buildTooManyRequestsResponse('change-password', LOGIN_LIMIT, limit);
        }

        const requestId = req.headers.get('x-request-id') ?? undefined;
        const result = await changePassword(
            session.user.id,
            body.currentPassword,
            body.newPassword,
            { requestId },
        );
        if (!result.ok) {
            return jsonResponse(
                {
                    error:
                        result.reason === 'no_password'
                            ? 'This account signs in with a social provider and has no password to change.'
                            : 'Your current password is incorrect.',
                },
                { status: 400 },
            );
        }

        await resetRateLimitDistributed(limitKey);

        // Every session — including this one — is now revoked.
        return jsonResponse({ ok: true, reauthRequired: true });
    }),
);
