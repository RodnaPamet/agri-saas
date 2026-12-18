import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getParcelSlope } from '@/app-layer/usecases/parcel-slope';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/agro/parcels/{parcelId}/slope
 *
 * How steep the parcel is, from the Copernicus GLO-30 elevation model (roadmap
 * step 3, #3521): mean, median and 90th percentile, and the area share in each
 * band of ДЗЕС (percent) and the nitrate programme (degrees).
 *
 * Not ETag'd, for the nitrate-zone route's reason: an edited outline changes
 * the answer.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; parcelId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse(await getParcelSlope(ctx, params.parcelId));
    },
);
