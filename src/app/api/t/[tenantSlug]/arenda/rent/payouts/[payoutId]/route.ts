import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { deleteRentPayout } from '@/app-layer/usecases/rent-payouts';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

type Ctx = { params: Promise<{ tenantSlug: string; payoutId: string }> };

/** Take a mis-keyed payout out of the figures. Its receipt number is not reused. */
export const DELETE = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: Ctx) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    return jsonResponse(await deleteRentPayout(ctx, params.payoutId));
});
