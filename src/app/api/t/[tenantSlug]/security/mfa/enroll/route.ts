import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getUserMfaStatus } from '@/app-layer/usecases/mfa';
import { owedForSession } from '@/lib/auth/mfa-requirement';
import { removeMfaEnrollment } from '@/app-layer/usecases/mfa-enrollment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { RemoveMfaEnrollmentSchema } from '@/app-layer/schemas/mfa.schemas';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';

/**
 * GET /api/t/[tenantSlug]/security/mfa/enroll
 *
 * Returns the current user's MFA enrollment status for this tenant.
 */
export const GET = withApiErrorHandling(async (
    req: NextRequest,
    { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
) => {
    const params = await paramsPromise;
    // Reading one's own status is part of enrolling (#3185). DELETE keeps the
    // requirement: removing a factor needs the factor.
    const ctx = await getTenantCtx(params, req, { allowOwedSecondFactor: true });
    const [status, owed] = await Promise.all([
        getUserMfaStatus(ctx),
        owedForSession({ userId: ctx.userId, userSessionId: ctx.userSessionId }),
    ]);

    // Whether THIS session still owes this farm's code, from the database. The
    // code page reads it to let go of a hold the cookie still carries after the
    // policy was switched off or the enrolment removed. A check that could not
    // complete answers "owed".
    const secondFactorOwed = owed.dependencyFailure || owed.pendingTenantIds.includes(ctx.tenantId);
    return jsonResponse({ ...status, secondFactorOwed });
});

/**
 * DELETE /api/t/[tenantSlug]/security/mfa/enroll
 *
 * Removes MFA enrollment for the authenticated user, or for a target user if
 * the caller is an admin. Body (optional): `{ targetUserId: "..." }`.
 *
 * ## An ABSENT body and an UNREADABLE one are different now — #3330
 *
 * This read the body as `try { targetUserId = (await req.json())?.targetUserId }
 * catch {}`, with the usecase resolving `targetUserId || ctx.userId`. Between
 * the empty catch and the `||`, EVERY way of getting the field wrong silently
 * retargeted the removal to the CALLER and answered `200 { removed: true }`:
 *
 *   · `{"targetUserid": …}` — a case typo
 *   · `{"userId": …}` — the wrong field name
 *   · `{"targetUserId": ""}` — an empty string
 *   · malformed JSON, or a missing `Content-Type` making `req.json()` throw
 *
 * So an admin resetting a locked-out member's second factor could remove their
 * OWN instead, read `removed: true` as success, and discover it at their next
 * sign-in — with the member still locked out. `removed: true` is *more*
 * reassuring in the wrong case, because the admin's enrolment certainly
 * existed while the target's might not have.
 *
 * `UserMfaEnrollment` is in `fail-closed-entities.ts` — an entity whose audit
 * row IS the compliance artifact, because it burns a credential. The trail was
 * intact throughout and recorded the WRONG USER, faithfully.
 *
 * The fix is to tell the two cases apart, which the empty catch erased:
 *
 *   · **no body at all** — the self-removal case, and legitimate. Still 200.
 *   · **a body that is present and does not parse** — a 400 `INVALID_JSON`.
 *   · **a body that parses and is not this request** — a 400 `INVALID_BODY`.
 *
 * Neither is swallowed into a self-removal any more, and they are two codes
 * rather than one because a transport mistake and a field mistake are fixed
 * by different people.
 *
 * `req.text()` rather than `req.json()` is what makes that distinction
 * available, which is the pattern `/api/admin/key-rotation` already uses.
 */
export const DELETE = withApiErrorHandling(async (
    req: NextRequest,
    { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);

    // `req.text()` rather than `req.json()`, so an ABSENT body and an
    // unreadable one are different observations. The two codes are the house
    // pair — `INVALID_JSON` for bytes that are not JSON, `INVALID_BODY` for
    // JSON that is not this request — so a client can tell a transport
    // mistake from a field mistake, and both already carry Bulgarian entries.
    const raw = await req.text();
    let targetUserId: string | undefined;
    if (raw.trim().length > 0) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch {
            // PRESENT and unreadable — not the same as absent (#3330).
            throw codedBadRequest(
                'INVALID_JSON',
                'Request body must be JSON. Send no body to remove your own enrolment.',
            );
        }
        const body = RemoveMfaEnrollmentSchema.safeParse(parsed);
        if (!body.success) {
            // The case the empty `catch` swallowed: a misspelled or unknown
            // key is a refusal, never a silent self-removal (#3330).
            throw codedBadRequest(
                'INVALID_BODY',
                'targetUserId must be a non-empty string, and no other field is '
                    + 'accepted. Send no body to remove your own enrolment.',
            );
        }
        targetUserId = body.data.targetUserId;
    }

    const result = await removeMfaEnrollment(ctx, targetUserId);

    if (!result.removed) {
        // CODED, not a bare `{ error: string }` (#3080). This path's 404 also
        // carries the tenant resolver's own coded refusals — every `/api/t/**`
        // route does — so a bare string here CONTRADICTED the envelope the spec
        // declares for the status, and a client switching on `error.code` read
        // `undefined`. `error-bodies-match-their-declared-schema` is what
        // refuses the mismatch, and it only surfaced once the path was
        // documented.
        //
        // Safe to change: the only in-repo consumer is the MFA settings page,
        // which checks `res.ok` and never reads this body.
        throw codedNotFound('MFA_ENROLLMENT_NOT_FOUND', 'No MFA enrollment found to remove.');
    }

    return jsonResponse({ success: true, message: 'MFA enrollment removed.' });
});
