/**
 * The caller's own referral code — P10.5 (#1201).
 *
 * GET reads it (`code: null` until minted) with its two counts; POST mints it
 * on first ask and is idempotent afterwards. Person-scoped under `/api/social/`
 * like `profile` and `blocks`: an invitation is from a PERSON, whichever farm
 * they happen to be in, and the #1655 deletion freeze applies — a person 30
 * days into an erasure request does not start inviting people.
 *
 * Gated on `social.referrals`, default OFF. The counts are the only thing the
 * inviter learns: never who opened the link, never who registered.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { ensureOwnReferral, readOwnReferral } from '@/app-layer/usecases/referrals';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { REFERRAL_CODE_LIMIT } from '@/lib/security/rate-limit';

export const GET = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req, { surface: 'social' });
    await assertFeatureEnabled('social.referrals', ctx.userId);
    return jsonResponse(await readOwnReferral(ctx));
});

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const ctx = await getUserCtx(req, { surface: 'social' });
        await assertFeatureEnabled('social.referrals', ctx.userId);
        return jsonResponse(await ensureOwnReferral(ctx));
    },
    { rateLimit: { config: REFERRAL_CODE_LIMIT, scope: 'referral-code' } },
);
