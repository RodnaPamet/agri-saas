import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getParcelLandscapeFeatures } from '@/app-layer/usecases/landscape-features';
import { requestLandscapeScan } from '@/app-layer/usecases/landscape-feature-scan-request';
import { withApiErrorHandling } from '@/lib/errors/api';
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
