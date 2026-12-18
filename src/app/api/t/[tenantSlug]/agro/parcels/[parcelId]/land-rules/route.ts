import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getParcelLandRules } from '@/app-layer/usecases/parcel-land-rules';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/agro/parcels/{parcelId}/land-rules
 *
 * «Какво важи» (roadmap step 4, #3521): which land rules apply to this
 * parcel — the water strip and its width, ДЗЕС 5's slope tillage, and inside
 * a nitrate vulnerable zone the programme's slope measures and nitrogen
 * ceiling — with the zone, slope and water answers behind them.
 *
 * Not ETag'd, for the reason its three inputs are not.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; parcelId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse(await getParcelLandRules(ctx, params.parcelId));
    },
);
