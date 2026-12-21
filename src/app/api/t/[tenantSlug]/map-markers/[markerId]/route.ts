import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { FarmMarkerUpdateSchema } from '@/app-layer/schemas/farm-marker.schemas';
import { deleteFarmMarker, updateFarmMarker } from '@/app-layer/usecases/farm-markers';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';

/**
 * PATCH  /api/t/{slug}/map-markers/{markerId} — change the note or move it (#3661)
 * DELETE /api/t/{slug}/map-markers/{markerId} — remove it
 */
type Ctx = { params: Promise<{ tenantSlug: string; markerId: string }> };

export const PATCH = withApiErrorHandling(
    withValidatedBody(FarmMarkerUpdateSchema, async (req, { params }: Ctx, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await updateFarmMarker(ctx, p.markerId, body));
    }),
);

export const DELETE = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse(await deleteFarmMarker(ctx, p.markerId));
});
