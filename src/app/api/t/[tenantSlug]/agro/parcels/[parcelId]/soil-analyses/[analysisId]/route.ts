import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { UpdateSoilAnalysisSchema } from '@/app-layer/schemas/parcel-history.schemas';
import { deleteSoilAnalysis, updateSoilAnalysis } from '@/app-layer/usecases/parcel-soil-analysis';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';

type Params = { params: Promise<{ tenantSlug: string; parcelId: string; analysisId: string }> };

/** Correct one: left out keeps, `null` empties. */
export const PATCH = withApiErrorHandling(
    withValidatedBody(UpdateSoilAnalysisSchema, async (req: NextRequest, { params }: Params, body) => {
        const { parcelId, analysisId, ...rest } = await params;
        const ctx = await getTenantCtx(rest, req);
        return jsonResponse(await updateSoilAnalysis(ctx, parcelId, analysisId, body));
    }),
);

export const DELETE = withApiErrorHandling(async (req: NextRequest, { params }: Params) => {
    const { parcelId, analysisId, ...rest } = await params;
    const ctx = await getTenantCtx(rest, req);
    await deleteSoilAnalysis(ctx, parcelId, analysisId);
    return jsonResponse({ ok: true });
});
