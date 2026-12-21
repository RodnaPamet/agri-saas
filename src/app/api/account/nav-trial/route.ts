/**
 * PUT /api/account/nav-trial — choose the bottom-bar layout under trial
 * (ADR 0003).
 *
 * Self-service, mirroring `/api/account/channel-digest`: it acts ONLY on the
 * authenticated session user. No GET, for that route's reason — the value
 * rides `/api/auth/me` as `user.navTrialLayout`.
 *
 * Refuses with 404 when `nav.hub-trial` is off for the caller, so a person
 * outside the cohort cannot record a choice they will never see. The key is a
 * literal so an operator can find the flag by reading this route.
 */
import type { NextRequest } from 'next/server';
import { getUserCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { NavTrialLayoutSchema, updateOwnNavTrialLayout } from '@/lib/account/nav-trial';

export const PUT = withApiErrorHandling(async (req: NextRequest) => {
    const ctx = await getUserCtx(req);
    await assertFeatureEnabled('nav.hub-trial', ctx.userId);

    const body = await req.json().catch(() => null);
    const parsed = NavTrialLayoutSchema.safeParse(body);
    if (!parsed.success) {
        throw codedBadRequest('INVALID_NAV_TRIAL_LAYOUT', 'layout must be USAGE or HUBS.');
    }

    const result = await updateOwnNavTrialLayout(ctx.userId, parsed.data.layout);
    return jsonResponse(result, { status: 200 });
});
