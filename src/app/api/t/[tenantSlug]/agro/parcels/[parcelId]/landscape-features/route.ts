import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { createLandscapeFeature, getParcelLandscapeFeatures } from '@/app-layer/usecases/landscape-features';
import { CreateLandscapeFeatureSchema } from '@/app-layer/schemas/landscape-features.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { requestLandscapeScan } from '@/app-layer/usecases/landscape-feature-scan-request';
import { withApiErrorHandling } from '@/lib/errors/api';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/agro/parcels/{parcelId}/landscape-features
 *
 * The ДЗЕС 8б landscape features detected on and within 5 m of the parcel
 * (#3575): suggested and confirmed, with outlines, measurements and imagery
 * dates. A parcel never scanned queues its scan and says so (`scanPending`);
 * the nightly sweep is the backstop.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; parcelId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const result = await getParcelLandscapeFeatures(ctx, params.parcelId);
        const scanPending = result.scannedAt === null ? await requestLandscapeScan(ctx, params.parcelId) : false;
        return jsonResponse({ ...result, scanPending });
    },
);

/**
 * POST /api/t/{slug}/agro/parcels/{parcelId}/landscape-features
 *
 * A feature the farmer drew on the parcel (#3619; owner 2026-12-19): its kind
 * and outline. CONFIRMED and the farmer's from the start; it must touch the
 * parcel or the 5 m round it. 201 with its id.
 */
export const POST = withApiErrorHandling(
    withValidatedBody(
        CreateLandscapeFeatureSchema,
        async (
            req,
            { params: paramsPromise }: { params: Promise<{ tenantSlug: string; parcelId: string }> },
            body,
        ) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            const created = await createLandscapeFeature(ctx, params.parcelId, body.kind, body.geometry, readIdempotencyKey(req));
            return jsonResponse(created, { status: 201 });
        },
    ),
);
