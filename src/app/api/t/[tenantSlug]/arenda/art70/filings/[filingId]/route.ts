import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { removeArt70Filing } from '@/app-layer/usecases/art70';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

type Ctx = { params: Promise<{ tenantSlug: string; filingId: string }> };

/** Take back «Подадох го» marked by mistake. The mark before it, if any, is in force again. */
export const DELETE = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: Ctx) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    await assertFeatureEnabled('arenda.art70', ctx.userId);
    return jsonResponse(await removeArt70Filing(ctx, params.filingId));
});
