import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { getLowestListingPrices } from '@/app-layer/usecases/exchange';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonWithETag } from '@/lib/http/etag';

/** GET: the lowest asking price per crop, across every farm's open offers. */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await params, req);
        await assertModuleEnabled(ctx, 'EXCHANGE');
        return jsonWithETag(req, { prices: await getLowestListingPrices(ctx) });
    },
);
