import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { createLandProperty, listLandProperties } from '@/app-layer/usecases/land-properties';
import { LandPropertySchema } from '@/app-layer/schemas/land-property.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';

/**
 * GET  /api/t/{slug}/arenda/properties — the register's cadastral имоти (#3636)
 * POST /api/t/{slug}/arenda/properties — add one
 */
type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    return jsonResponse({ properties: await listLandProperties(ctx) });
});

export const POST = withApiErrorHandling(
    withValidatedBody(LandPropertySchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await createLandProperty(ctx, body, readIdempotencyKey(req)), { status: 201 });
    }),
);
