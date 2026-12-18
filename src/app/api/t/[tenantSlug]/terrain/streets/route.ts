import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { findStreets } from '@/app-layer/usecases/street-slope';
import { StreetSearchQuerySchema } from '@/app-layer/schemas/street-slope.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/terrain/streets?q=&lang=
 *
 * Streets anywhere in the world matching `q`, from OpenStreetMap (#3597).
 * Searched on Enter, never per keystroke — Nominatim's usage policy — and
 * the whole deployment shares one search a second, so a busy moment answers
 * 429 GEOCODER_BUSY rather than going over it.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const parsed = StreetSearchQuerySchema.safeParse({
            q: req.nextUrl.searchParams.get('q') ?? '',
            lang: req.nextUrl.searchParams.get('lang') ?? undefined,
        });
        if (!parsed.success) throw codedBadRequest('INVALID_BODY', 'q must be 3–200 characters; lang bg or en.');
        return jsonResponse(await findStreets(ctx, parsed.data.q, parsed.data.lang));
    },
);
