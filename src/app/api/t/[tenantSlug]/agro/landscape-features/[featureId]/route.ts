import { getTenantCtx } from '@/app-layer/context';
import { decideLandscapeFeature, setLandscapeFeatureKind } from '@/app-layer/usecases/landscape-features';
import { DecideLandscapeFeatureSchema } from '@/app-layer/schemas/landscape-features.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';

/**
 * PATCH /api/t/{slug}/agro/landscape-features/{featureId}
 *
 * Confirm a detected feature, or delete it (#3575). Deleting hides the
 * suggestion — it does not record that the trees are gone — and a later scan
 * does not bring it back. `kind` changes what it is (#3619); with both, the
 * kind first, then the status.
 */
export const PATCH = withApiErrorHandling(
    withValidatedBody(
        DecideLandscapeFeatureSchema,
        async (
            req,
            { params: paramsPromise }: { params: Promise<{ tenantSlug: string; featureId: string }> },
            body,
        ) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            const kind = body.kind ? await setLandscapeFeatureKind(ctx, params.featureId, body.kind) : null;
            const decided = body.status ? await decideLandscapeFeature(ctx, params.featureId, body.status) : null;
            return jsonResponse({ id: params.featureId, ...(kind ? { kind: kind.kind } : {}), ...(decided ? { status: decided.status } : {}) });
        },
    ),
);
