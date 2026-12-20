import { getTenantCtx } from '@/app-layer/context';
import { setLandOwnerHeirs } from '@/app-layer/usecases/land-owners';
import { LandOwnerHeirsSchema } from '@/app-layer/schemas/land-owner.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/** PUT /api/t/{slug}/arenda/owners/{ownerId}/heirs — a deceased owner's heirs, whole list */
type Ctx = { params: Promise<{ tenantSlug: string; ownerId: string }> };

export const PUT = withApiErrorHandling(
    withValidatedBody(LandOwnerHeirsSchema, async (req, { params }: Ctx, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await setLandOwnerHeirs(ctx, p.ownerId, body));
    }),
);
