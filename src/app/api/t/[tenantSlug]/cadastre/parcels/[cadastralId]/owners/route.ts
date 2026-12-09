/**
 * GET — the owners of one cadastral parcel, for the phone's parcel «i» page
 * (owner ruling 2026-12-09, #3474).
 *
 * Companies, municipalities and the state by name and ЕИК from КАИС open
 * data; the private owners КАИС masks as a COUNT only; and the farm's own
 * lessor if it leases this parcel. Private names are not available here by
 * design: КАИС masks them at source, and the paid registers that hold them
 * are per-search services for the person searching — the phone links the
 * farmer to the Имотен регистър for that.
 *
 * The first look in a settlement fetches its register: `state: 'pending'`
 * with `Retry-After` while that runs.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { CADASTRE_LOOKUP_RETRY_AFTER_SECONDS } from '@/lib/cadastre/lookup-index';
import { cadastreParcelOwners, isCadastralParcelId } from '@/app-layer/usecases/cadastre-owners';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; cadastralId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const cadastralId = decodeURIComponent(params.cadastralId).trim();
        if (!isCadastralParcelId(cadastralId)) {
            throw codedBadRequest('CADASTRAL_ID_INVALID', 'Not a cadastral parcel number');
        }
        const owners = await cadastreParcelOwners(ctx, cadastralId);
        const pending = owners.state === 'pending';
        const headers: Record<string, string> = {
            // The farm's lessor rides in this answer: never a shared cache.
            'Cache-Control': owners.state === 'ready' ? 'private, max-age=3600' : 'no-store',
        };
        if (pending) headers['Retry-After'] = String(CADASTRE_LOOKUP_RETRY_AFTER_SECONDS);
        return jsonResponse(
            { ...owners, retryAfterSeconds: pending ? CADASTRE_LOOKUP_RETRY_AFTER_SECONDS : null },
            { headers },
        );
    },
);
