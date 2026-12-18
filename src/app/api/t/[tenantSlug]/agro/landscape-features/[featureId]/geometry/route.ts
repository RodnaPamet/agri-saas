import { getTenantCtx } from '@/app-layer/context';
import { reshapeLandscapeFeature } from '@/app-layer/usecases/landscape-features';
import { ReshapeLandscapeFeatureSchema } from '@/app-layer/schemas/landscape-features.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';

/**
 * PUT /api/t/{slug}/agro/landscape-features/{featureId}/geometry
 *
 * Redraw a feature's outline (#3575; web only, owner 2026-12-18). The feature
 * becomes the farmer's — source `farmer`, CONFIRMED — and is measured again.
 */
export const PUT = withApiErrorHandling(
    withValidatedBody(
        ReshapeLandscapeFeatureSchema,
        async (
            req,
            { params: paramsPromise }: { params: Promise<{ tenantSlug: string; featureId: string }> },
            body,
        ) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            return jsonResponse(await reshapeLandscapeFeature(ctx, params.featureId, body.geometry));
        },
    ),
);
