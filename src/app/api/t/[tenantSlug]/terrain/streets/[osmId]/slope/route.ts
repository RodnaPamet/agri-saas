import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { streetSlope } from '@/app-layer/usecases/street-slope';
import { StreetSlopeParamsSchema, StreetSlopeQuerySchema } from '@/app-layer/schemas/street-slope.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/t/{slug}/terrain/streets/{osmId}/slope?lang=
 *
 * How steep the street is along its length (#3597): overall grade, the
 * steepest stretch, climb and descent, in % and degrees, with the profile
 * and the line to draw. Heights from Copernicus GLO-30, read off AWS.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string; osmId: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const id = StreetSlopeParamsSchema.safeParse({ osmId: params.osmId });
        const query = StreetSlopeQuerySchema.safeParse({ lang: req.nextUrl.searchParams.get('lang') ?? undefined });
        if (!id.success || !query.success) throw codedBadRequest('INVALID_BODY', 'osmId must look like W123; lang bg or en.');
        return jsonResponse(await streetSlope(ctx, id.data.osmId, query.data.lang));
    },
);
