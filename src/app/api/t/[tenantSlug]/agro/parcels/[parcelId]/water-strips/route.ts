import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getParcelWaterStrips } from '@/app-layer/usecases/water-strips';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/agro/parcels/{parcelId}/water-strips
 *
 * The surface water near this parcel — the cadastre's water parcels, then
 * OpenStreetMap — and how much of the parcel lies within 5, 10 and 50 m of
 * it (roadmap step 2, #3521). Which width applies waits on the slope.
 *
 * Not ETag'd, for the nitrate-zone route's reason: an edited outline or a
 * re-indexed settlement changes the answer, and a stale "no water" is the
 * wrong thing to serve.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; parcelId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse(await getParcelWaterStrips(ctx, params.parcelId));
    },
);
