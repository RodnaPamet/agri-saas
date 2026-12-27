import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { WaitingPeriodQuerySchema } from '@/app-layer/schemas/waiting-period.schemas';
import { fieldConclusionsFor } from '@/app-layer/usecases/field-conclusions';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';

/** What follows for some fields on a day, with the reasons (#4041). */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await paramsPromise, req);
        await assertModuleEnabled(ctx, 'JOURNAL');
        const { day, ...place } = WaitingPeriodQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await fieldConclusionsFor(ctx, place, day));
    },
);
