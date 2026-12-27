import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { CreateSoilAnalysisSchema } from '@/app-layer/schemas/parcel-history.schemas';
import { createSoilAnalysis } from '@/app-layer/usecases/parcel-soil-analysis';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';
import { withValidatedBody } from '@/lib/validation/route';

/** POST /api/t/{slug}/agro/parcels/{parcelId}/soil-analyses — a laboratory's report (#4012). */
export const POST = withApiErrorHandling(
    withValidatedBody(
        CreateSoilAnalysisSchema,
        async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string; parcelId: string }> }, body) => {
            const { parcelId, ...rest } = await params;
            const ctx = await getTenantCtx(rest, req);
            return jsonResponse(await createSoilAnalysis(ctx, parcelId, body, readIdempotencyKey(req)), { status: 201 });
        },
    ),
);
