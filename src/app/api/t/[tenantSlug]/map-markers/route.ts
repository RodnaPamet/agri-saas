import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { FarmMarkerCreateSchema } from '@/app-layer/schemas/farm-marker.schemas';
import { createFarmMarker, listFarmMarkers } from '@/app-layer/usecases/farm-markers';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonWithETag } from '@/lib/http/etag';
import { withValidatedBody } from '@/lib/validation/route';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';

/**
 * GET  /api/t/{slug}/map-markers — the farm's map markers (#3661)
 * POST /api/t/{slug}/map-markers — add one: a point and a note
 */
type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    return jsonWithETag(req, { markers: await listFarmMarkers(ctx) });
});

export const POST = withApiErrorHandling(
    withValidatedBody(FarmMarkerCreateSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await createFarmMarker(ctx, body, readIdempotencyKey(req)), { status: 201 });
    }),
);
