import { getTenantCtx } from '@/app-layer/context';
import { getStockCount, recordStockCount } from '@/app-layer/usecases/stock-count';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { StockCountSchema } from '@/app-layer/schemas/inventory.schemas';

type Params = { params: Promise<{ tenantSlug: string }> };

/** The products to count and the days the count can start from. */
export const GET = withApiErrorHandling(async (req, { params }: Params) => {
    const ctx = await getTenantCtx(await params, req);
    await assertModuleEnabled(ctx, 'INVENTORY');
    await assertFeatureEnabled('stock.opening-count', ctx.userId);
    return jsonResponse(await getStockCount(ctx));
});

/** What was counted. From its first day on, the diary deducts from the store. */
export const POST = withApiErrorHandling(
    withValidatedBody(StockCountSchema, async (req, { params }: Params, body) => {
        const ctx = await getTenantCtx(await params, req);
        await assertModuleEnabled(ctx, 'INVENTORY');
        await assertFeatureEnabled('stock.opening-count', ctx.userId);
        return jsonResponse(await recordStockCount(ctx, body));
    }),
);
