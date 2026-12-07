/**
 * `GET /api/t/{tenantSlug}/locations/{id}/parcels/{parcelId}/cadastre` — the
 * КАИС имоти inside one of the farm's parcels (#3424).
 *
 * Owner, 2026-12-07: a farm's numbered parcel is often a whole масив or more
 * («20688.13» is all 118 имоти of масив 13), so it has no single full
 * number; the map keeps the field's name and lists the имоти inside, each
 * with its own. 404 `PARCEL_NOT_FOUND` when the parcel is not this farm's, in
 * that block.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedNotFound } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { listFieldCadastreParcels } from '@/app-layer/usecases/cadastre-search';
import type { FieldCadastreResponse } from '@/lib/dto/cadastre-search.dto';

export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; id: string; parcelId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);

        const outcome = await listFieldCadastreParcels(ctx, params.id, params.parcelId);
        if (!outcome) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');

        const pending = outcome.state === 'pending';
        const body: FieldCadastreResponse = {
            ...outcome,
            retryAfterSeconds: pending ? CADASTRE_LOOKUP_RETRY_AFTER_SECONDS : null,
        };
        // Not cached: the answer follows the field's outline, which the farmer edits.
        const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
        if (pending) headers['Retry-After'] = String(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS);
        return jsonResponse(body, { headers });
    },
);
