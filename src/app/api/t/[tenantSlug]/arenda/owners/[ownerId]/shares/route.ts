import { getTenantCtx } from '@/app-layer/context';
import { setLandOwnerShares } from '@/app-layer/usecases/land-owners';
import { LandOwnerSharesSchema } from '@/app-layer/schemas/land-owner.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/** PUT /api/t/{slug}/arenda/owners/{ownerId}/shares — the owner's deed shares, whole list */
type Ctx = { params: Promise<{ tenantSlug: string; ownerId: string }> };

export const PUT = withApiErrorHandling(
    withValidatedBody(LandOwnerSharesSchema, async (req, { params }: Ctx, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await setLandOwnerShares(ctx, p.ownerId, body));
    }),
);
