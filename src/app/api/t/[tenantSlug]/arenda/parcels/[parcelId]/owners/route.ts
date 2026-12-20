import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getParcelOwners } from '@/app-layer/usecases/land-owners';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/** GET /api/t/{slug}/arenda/parcels/{parcelId}/owners — who holds the parcel today, down the heirs */
type Ctx = { params: Promise<{ tenantSlug: string; parcelId: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse(await getParcelOwners(ctx, p.parcelId));
});
