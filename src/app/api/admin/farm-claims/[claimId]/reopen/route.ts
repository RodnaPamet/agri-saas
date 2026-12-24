/**
 * `POST /api/admin/farm-claims/:claimId/reopen` — a DISPUTED claim, or a
 * VERIFIED УРН, goes back to PENDING, with a reason (OD76, #3862). The keyed door; the console's twin is
 * under `/api/t/[tenantSlug]/admin/farm-claims`.
 *
 * It promotes nothing: the claim is verified or disputed again like any other.
 */
import { NextRequest } from 'next/server';

import { ReopenFarmClaimSchema } from '@/app-layer/schemas/farm-claim.schemas';
import { reopenFarmClaim } from '@/app-layer/usecases/farm-identity-review';
import { jsonResponse } from '@/lib/api-response';
import { moderatorRefFor } from '@/lib/auth/platform-admin';
import { platformKeyGate } from '@/lib/auth/platform-key-gate';
import { withApiErrorHandling } from '@/lib/errors/api';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

const STATUS_FOR = {
    REOPENED: 200,
    WITHDRAWN: 200,
    REASON_LOOKS_LIKE_EGN: 400,
    NOT_FOUND: 404,
    NOT_DISPUTED: 409,
} as const;

export const POST = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ claimId: string }> }) => {
        const gate = platformKeyGate(req);
        if (!gate.ok) return gate.response;

        const { claimId } = await params;
        const parsed = ReopenFarmClaimSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return jsonResponse({ error: 'invalid_request' }, { status: 400 });

        const outcome = await reopenFarmClaim({
            claimId,
            reason: parsed.data.reason,
            reviewedBy: moderatorRefFor(gate.actor),
        });
        return jsonResponse(outcome, { status: STATUS_FOR[outcome.result] });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'platform-farm-claim-reopen' } },
);
