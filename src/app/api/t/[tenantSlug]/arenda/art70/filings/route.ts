/**
 * POST …/arenda/art70/filings — «Подадох го» (#4098): keep what the register
 * says now as the application that was handed in, so a later change can be told
 * (чл. 71 ППЗСПЗЗ). Dark while `arenda.art70` is off.
 */
import { getTenantCtx } from '@/app-layer/context';
import { recordArt70Filing } from '@/app-layer/usecases/art70';
import { Art70FilingSchema } from '@/app-layer/schemas/land-rent.schemas';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';

type Ctx = { params: Promise<{ tenantSlug: string }> };

export const POST = withApiErrorHandling(
    withValidatedBody(Art70FilingSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        await assertFeatureEnabled('arenda.art70', ctx.userId);
        return jsonResponse(await recordArt70Filing(ctx, body), { status: 201 });
    }),
);
