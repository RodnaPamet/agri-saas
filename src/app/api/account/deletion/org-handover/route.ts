/**
 * POST /api/account/deletion/org-handover — make a colleague an ORG_ADMIN of an
 * organisation the caller is the only one of, before (or during the 30-day
 * freeze after) asking to delete the account (#3797).
 *
 * Everything the farm handover's route says about the freeze (exempt) and
 * about a SUSPENDED caller (refused) holds here for the same reasons.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { handOverOrg } from '@/app-layer/usecases/sole-admin-handover';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { HandOverOrgSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const ctx = await getUserCtx(req);

        const parsed = HandOverOrgSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) {
            throw codedBadRequest('ORG_HANDOVER_INPUT_REQUIRED', 'Choose the organisation and its new administrator.');
        }

        const result = await handOverOrg(ctx, parsed.data);
        return jsonResponse(result, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'account-deletion-org-handover' } },
);
