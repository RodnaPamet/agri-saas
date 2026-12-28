/**
 * «Полезно» on a channel post (#3858): `PUT` gives it, `DELETE` takes it back.
 * Both answer with the count as it stands, and both may be repeated.
 */
import type { NextRequest } from 'next/server';

import { getUserCtx } from '@/app-layer/context';
import { setHelpful } from '@/app-layer/usecases/channels';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertFeatureEnabled } from '@/lib/feature-flags';

type Args = { params: Promise<{ postId: string }> };

export const PUT = withApiErrorHandling(async (req: NextRequest, { params }: Args) => {
    const ctx = await getUserCtx(req, { surface: 'social' });
    await assertFeatureEnabled('social.channels', ctx.userId);
    return jsonResponse(await setHelpful(ctx, (await params).postId, true));
});

export const DELETE = withApiErrorHandling(async (req: NextRequest, { params }: Args) => {
    const ctx = await getUserCtx(req, { surface: 'social' });
    await assertFeatureEnabled('social.channels', ctx.userId);
    return jsonResponse(await setHelpful(ctx, (await params).postId, false));
});
