import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { deleteLandProperty, updateLandProperty } from '@/app-layer/usecases/land-properties';
import { LandPropertyUpdateSchema } from '@/app-layer/schemas/land-property.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * PATCH  /api/t/{slug}/arenda/properties/{propertyId} — change an имот (#3636)
 * DELETE /api/t/{slug}/arenda/properties/{propertyId} — take it off the register
 */
type Ctx = { params: Promise<{ tenantSlug: string; propertyId: string }> };

export const PATCH = withApiErrorHandling(
    withValidatedBody(LandPropertyUpdateSchema, async (req, { params }: Ctx, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await updateLandProperty(ctx, p.propertyId, body));
    }),
);

export const DELETE = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse(await deleteLandProperty(ctx, p.propertyId));
});
