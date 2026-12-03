import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getUserMfaStatus } from '@/app-layer/usecases/mfa';
import { removeMfaEnrollment } from '@/app-layer/usecases/mfa-enrollment';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedNotFound } from '@/lib/errors/types';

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
    const status = await getUserMfaStatus(ctx);

    return jsonResponse(status);
});

/**
 * DELETE /api/t/[tenantSlug]/security/mfa/enroll
 *
 * Removes MFA enrollment for the authenticated user (or a target user if admin).
 * Body (optional): { targetUserId: "..." }
 */
export const DELETE = withApiErrorHandling(async (
    req: NextRequest,
    { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> },
) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);

    let targetUserId: string | undefined;
    try {
        const body = await req.json();
        targetUserId = body?.targetUserId;
    } catch {
        // No body — remove own enrollment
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
