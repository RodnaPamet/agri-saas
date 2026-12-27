import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { RegisterCheckQuerySchema } from '@/app-layer/schemas/register-check.schemas';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { checkSprayInRegister } from '@/app-layer/usecases/register-check';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';

/** What of a spraying does not agree with the БАБХ register (#4037). */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await paramsPromise, req);
        await assertModuleEnabled(ctx, 'JOURNAL');
        return jsonResponse(await checkSprayInRegister(ctx, RegisterCheckQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams))));
    },
);
