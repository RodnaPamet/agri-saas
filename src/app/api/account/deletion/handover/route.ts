/**
 * POST /api/account/deletion/handover — make a colleague the owner of a farm
 * the caller is the only owner of, before (or during the 30-day freeze after)
 * asking to delete the account (owner decision 2026-12-22).
 *
 * Freeze-EXEMPT (`deletion-freeze-exempt.ts`): it only gives control away, and
 * it is the one fix for the farm being left ownerless. A SUSPENDED caller is
 * refused (the `getUserCtx` default): unlike cancelling the deletion, a
 * handover is not a way out of the suspension, and an account locked out of
 * its farms must not decide who runs them.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { handOverFarm } from '@/app-layer/usecases/sole-owner-handover';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { HandOverFarmSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const ctx = await getUserCtx(req);

        const parsed = HandOverFarmSchema.safeParse(await req.json().catch(() => null));
        if (!parsed.success) {
            throw codedBadRequest('HANDOVER_INPUT_REQUIRED', 'Choose the farm and its new owner.');
        }

        const result = await handOverFarm(ctx, parsed.data);
        return jsonResponse(result, { headers: { 'Cache-Control': 'no-store' } });
    },
    { rateLimit: { config: LOGIN_LIMIT, scope: 'account-deletion-handover' } },
);
