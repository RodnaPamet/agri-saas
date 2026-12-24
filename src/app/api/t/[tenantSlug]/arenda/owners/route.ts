import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { createLandOwner, listLandOwners } from '@/app-layer/usecases/land-owners';
import { LandOwnerSchema } from '@/app-layer/schemas/land-owner.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';

/**
 * GET  /api/t/{slug}/arenda/owners — the farm's owners and heirs register (#3636)
 * POST /api/t/{slug}/arenda/owners — add a person (no ЕГН: name, address, phone)
 */
type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    return jsonResponse({ owners: await listLandOwners(ctx) });
});

export const POST = withApiErrorHandling(
    withValidatedBody(LandOwnerSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await createLandOwner(ctx, body, readIdempotencyKey(req)), { status: 201 });
    }),
);
