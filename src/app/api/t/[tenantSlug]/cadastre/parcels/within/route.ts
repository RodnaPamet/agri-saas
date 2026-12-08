/**
 * `POST /api/t/{tenantSlug}/cadastre/parcels/within` — the КАИС имоти inside
 * a physical block (ФБ) the phone shows on the orthophoto map, the farm's or
 * a neighbour's (owner, 2026-12-08, #3459).
 *
 * A POST because the outline is a body, not because anything is written —
 * beyond, as for a lookup, starting the КАИС download of a settlement not yet
 * indexed. The outline is МЗХ's public ФБ; the ФБ number, when sent, names
 * the settlement to try first. 400 `CADASTRE_OUTLINE_TOO_LARGE` for an
 * outline wider than any ФБ, so this cannot be turned into a scan.
 */
import { getTenantCtx } from '@/app-layer/context';
import { listCadastreParcelsWithin, WITHIN_MAX_SPAN_DEG } from '@/app-layer/usecases/cadastre-search';
import { CadastreWithinRequestSchema } from '@/lib/dto/cadastre-search.dto';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';
import { withValidatedBody } from '@/lib/validation/route';
import type { FieldCadastreResponse } from '@/lib/dto/cadastre-search.dto';
import type { MultiPolygon, Polygon } from 'geojson';

export const POST = withApiErrorHandling(
    withValidatedBody(
        CadastreWithinRequestSchema,
        async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }, body) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            const hint = body.block?.trim().match(/^([0-9]{5})-/)?.[1] ?? null;
            const outcome = await listCadastreParcelsWithin(ctx, body.geometry as Polygon | MultiPolygon, hint);
            if ('tooLarge' in outcome) {
                throw codedBadRequest(
                    'CADASTRE_OUTLINE_TOO_LARGE',
                    `The outline is wider than ${WITHIN_MAX_SPAN_DEG}° — larger than any physical block.`,
                    { maxDegrees: WITHIN_MAX_SPAN_DEG },
                );
            }
            const pending = outcome.state === 'pending';
            const response: FieldCadastreResponse = {
                ...outcome,
                retryAfterSeconds: pending ? CADASTRE_LOOKUP_RETRY_AFTER_SECONDS : null,
            };
            const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
            if (pending) headers['Retry-After'] = String(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS);
            return jsonResponse(response, { headers });
        },
    ),
);
