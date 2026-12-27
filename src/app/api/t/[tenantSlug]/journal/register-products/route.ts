import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { listRegisterProducts } from '@/app-layer/usecases/register-products';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonWithETag } from '@/lib/http/etag';

/** The names of the БАБХ register, for the field a product is typed in (#4037). */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await paramsPromise, req);
        await assertModuleEnabled(ctx, 'JOURNAL');
        return jsonWithETag(req, await listRegisterProducts(ctx));
    },
);
