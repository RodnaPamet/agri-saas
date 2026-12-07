/**
 * `GET /api/t/{tenantSlug}/cadastre/parcels/search?q=` — cadastre parcels whose
 * number STARTS WITH `q`, anywhere in Bulgaria (#3424; owner, 2026-12-07).
 *
 * `q` must start with the five-digit ЕКАТТЕ, which names the settlement's
 * КАИС archive to read (`parseCadastrePrefix`). One that does not is a 200
 * with `invalid: true` and nothing searched, as the lookup answers an invalid
 * id — a half-typed number is not a client error.
 *
 * Caching follows the lookup: a settled answer is private for an hour, and a
 * pending, unavailable or unconfigured one is `no-store` so the next request
 * asks again; a pending one also carries `Retry-After`.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { parseCadastrePrefix } from '@/lib/cadastre/search-prefix';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { searchCadastreByPrefix } from '@/app-layer/usecases/cadastre-search';
import type { CadastreSearchResponse } from '@/lib/dto/cadastre-search.dto';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);

        const prefix = parseCadastrePrefix(req.nextUrl.searchParams.get('q'));
        if (!prefix) {
            const body: CadastreSearchResponse = {
                configured: true,
                state: 'ok',
                features: [],
                truncated: false,
                retryAfterSeconds: null,
                invalid: true,
            };
            return jsonResponse(body, { headers: { 'Cache-Control': 'no-store' } });
        }

        const outcome = await searchCadastreByPrefix(ctx, prefix);
        const pending = outcome.state === 'pending';
        const body: CadastreSearchResponse = {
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
