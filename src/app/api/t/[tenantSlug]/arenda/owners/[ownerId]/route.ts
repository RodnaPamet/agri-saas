import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { deleteLandOwner, updateLandOwner } from '@/app-layer/usecases/land-owners';
import { LandOwnerSchema } from '@/app-layer/schemas/land-owner.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * PATCH  /api/t/{slug}/arenda/owners/{ownerId} — change a person (any subset)
 * DELETE /api/t/{slug}/arenda/owners/{ownerId} — remove them, with their shares
 */
type Ctx = { params: Promise<{ tenantSlug: string; ownerId: string }> };

export const PATCH = withApiErrorHandling(
    withValidatedBody(LandOwnerSchema.partial(), async (req, { params }: Ctx, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await updateLandOwner(ctx, p.ownerId, body));
    }),
);

export const DELETE = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse(await deleteLandOwner(ctx, p.ownerId));
});
