import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { mergeLandOwners, previewLandOwnerMerge } from '@/app-layer/usecases/land-owner-merge';
import { LandOwnerMergeSchema } from '@/app-layer/schemas/land-owner.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * «Обедини с…» on a person entered twice (#3765).
 *
 * GET  /api/t/{slug}/arenda/owners/{ownerId}/merge?into={id} — what would move, or why it is refused
 * POST /api/t/{slug}/arenda/owners/{ownerId}/merge           — merge {ownerId} into `intoId`; not undoable
 */
type Ctx = { params: Promise<{ tenantSlug: string; ownerId: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    const { intoId } = LandOwnerMergeSchema.pick({ intoId: true }).parse({ intoId: req.nextUrl.searchParams.get('into') });
    return jsonResponse(await previewLandOwnerMerge(ctx, p.ownerId, intoId), {
        headers: { 'Cache-Control': 'private, no-store' },
    });
});

export const POST = withApiErrorHandling(
    withValidatedBody(LandOwnerMergeSchema, async (req, { params }: Ctx, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await mergeLandOwners(ctx, p.ownerId, body));
    }),
);
