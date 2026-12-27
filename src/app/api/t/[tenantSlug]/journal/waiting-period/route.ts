import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { WaitingPeriodQuerySchema } from '@/app-layer/schemas/waiting-period.schemas';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { waitingPeriods } from '@/app-layer/usecases/waiting-period';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';

/** Which sprays stand in the way of a harvest on a day (#4036). */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await paramsPromise, req);
        await assertModuleEnabled(ctx, 'JOURNAL');
        const { day, ...place } = WaitingPeriodQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await waitingPeriods(ctx, place, day));
    },
);
