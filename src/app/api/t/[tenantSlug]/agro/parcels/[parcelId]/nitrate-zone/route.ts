import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import {
    declareParcelNitrateZone,
    getParcelNitrateZoneCoverage,
} from '@/app-layer/usecases/nitrate-zone-coverage';
import { DeclareNitrateZoneSchema } from '@/app-layer/schemas/nitrate-zone.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/agro/parcels/{parcelId}/nitrate-zone
 *
 * Whether this parcel lies in a nitrate vulnerable zone (#3525), computed from
 * its outline against the official boundary — `inside`, `outside`, `partial`
 * or `unknown`. Computed here so web and phone show the same answer.
 *
 * Not ETag'd: the answer changes when the outline is edited or a new
 * designation is loaded, neither of which this route can see cheaply, and a
 * stale `inside` is exactly the wrong thing to serve.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; parcelId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse(await getParcelNitrateZoneCoverage(ctx, params.parcelId));
    },
);

/**
 * PUT — the farmer's own statement that the parcel is (`true`) or is not
 * (`false`) in a zone, or `null` to withdraw it. Answers with the coverage as
 * it now reads, so the client redraws from one response.
 */
export const PUT = withApiErrorHandling(
    withValidatedBody(
        DeclareNitrateZoneSchema,
        async (
            req,
            { params: paramsPromise }: { params: Promise<{ tenantSlug: string; parcelId: string }> },
            body,
        ) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            return jsonResponse(await declareParcelNitrateZone(ctx, params.parcelId, body.inZone));
        },
    ),
);
