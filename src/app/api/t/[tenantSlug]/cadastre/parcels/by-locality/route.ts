/**
 * GET /api/t/{slug}/cadastre/parcels/by-locality?q=<местност>&ekatte=<a,b> —
 * имоти by местност within the named settlements (#3666; owner 2026-12-21).
 * A `q` of fewer than two letters, or no valid settlement, is a 200 with
 * `invalid: true` and nothing searched — the partial-number search's shape.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { LOCALITY_MAX_SETTLEMENTS, searchCadastreByLocality } from '@/app-layer/usecases/cadastre-search';
import type { CadastreLocalitySearchResponse } from '@/lib/dto/cadastre-search.dto';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);

        const query = (req.nextUrl.searchParams.get('q') ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
        const ekattes = (req.nextUrl.searchParams.get('ekatte') ?? '')
            .split(',')
            .map((e) => e.trim())
            .filter((e) => /^[0-9]{5}$/.test(e))
            .slice(0, LOCALITY_MAX_SETTLEMENTS);
        if ((query.match(/\p{L}/gu) ?? []).length < 2 || ekattes.length === 0) {
            const body: CadastreLocalitySearchResponse = {
                configured: true, state: 'ok', features: [], truncated: false,
                retryAfterSeconds: null, localities: [], invalid: true,
            };
            return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
        }

        const outcome = await searchCadastreByLocality(ctx, query, ekattes);
        const pending = outcome.state === 'pending';
        const body: CadastreLocalitySearchResponse = {
            ...outcome,
            retryAfterSeconds: pending ? CADASTRE_LOOKUP_RETRY_AFTER_SECONDS : null,
            invalid: false,
        };
        const settled = outcome.configured && (outcome.state === 'ok' || outcome.state === 'noSettlement');
        const headers: Record<string, string> = { 'Cache-Control': settled ? 'private, max-age=3600' : 'no-store' };
        if (pending) headers['Retry-After'] = String(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS);
        return jsonResponse(body, { headers });
    },
);
