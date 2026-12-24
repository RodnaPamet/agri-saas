import { NextRequest } from 'next/server';

import { ReopenFarmClaimSchema } from '@/app-layer/schemas/farm-claim.schemas';
import { reopenFarmClaim } from '@/app-layer/usecases/farm-identity-review';
import { jsonResponse } from '@/lib/api-response';
import { moderatorRefFor } from '@/lib/auth/platform-admin';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { requirePermission } from '@/lib/security/permission-middleware';

export const runtime = 'nodejs';

const STATUS_FOR = {
    REOPENED: 200,
    WITHDRAWN: 200,
    REASON_LOOKS_LIKE_EGN: 400,
    NOT_FOUND: 404,
    NOT_DISPUTED: 409,
} as const;

/**
 * A DISPUTED claim, or a VERIFIED УРН, goes back to PENDING, from the review
 * page (OD76, #3862).
 *
 * The same two gates as the verify and dispute routes beside this one, and the
 * same attribution: the reviewer comes from the session, never from the body.
 */
export const POST = withApiErrorHandling(
    requirePermission<{ tenantSlug: string; claimId: string }>(
        'admin.manage',
        async (req: NextRequest, { params }, ctx) => {
            assertPlatformSupport(ctx);

            const parsed = ReopenFarmClaimSchema.safeParse(await req.json().catch(() => null));
            if (!parsed.success) throw codedBadRequest('INVALID_BODY', 'A reason is required.');

            const outcome = await reopenFarmClaim({
                claimId: params.claimId,
                reason: parsed.data.reason,
                reviewedBy: moderatorRefFor({ kind: 'user', userId: ctx.userId }),
            });
            return jsonResponse(outcome, { status: STATUS_FOR[outcome.result] });
        },
    ),
);
