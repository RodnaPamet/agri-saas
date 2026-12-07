/**
 * `GET /api/t/{tenantSlug}/ortho/blocks/search?q=` — МЗХ physical blocks (ФБ)
 * whose number STARTS WITH `q` (#3424; owner, 2026-12-07).
 *
 * `q` is «ЕКАТТЕ-digits» (`parseBlockPrefix`); anything else is a 200 with
 * `invalid: true` and nothing asked. Behind the `agro.orthophoto` flag and an
 * operator-set upstream, as every `/ortho` route.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { parseBlockPrefix } from '@/lib/cadastre/search-prefix';
import { searchOrthoBlocks } from '@/app-layer/usecases/ortho-imagery';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);

        const prefix = parseBlockPrefix(req.nextUrl.searchParams.get('q'));
        if (!prefix) {
            return jsonResponse(
                { type: 'FeatureCollection' as const, year: null, truncated: false, unavailable: false, invalid: true, features: [] },
                { headers: { 'Cache-Control': 'no-store' } },
            );
        }

        const found = await searchOrthoBlocks(ctx, prefix);
        return jsonResponse(
            {
                type: 'FeatureCollection' as const,
                year: found.year,
                truncated: found.truncated,
                unavailable: found.unavailable,
                invalid: false,
                features: found.features.map((b) => ({
                    type: 'Feature' as const,
                    geometry: b.geometry,
                    properties: { id: b.id, usage: b.usage, usageCode: b.usageCode },
                })),
            },
            { headers: { 'Cache-Control': found.unavailable ? 'no-store' : 'private, max-age=3600' } },
        );
    },
);
