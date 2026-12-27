import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { StockUsePreviewQuerySchema } from '@/app-layer/schemas/catalog.schemas';
import { previewStockUse } from '@/app-layer/usecases/stock-use-preview';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';

/** What a treatment would take from the store, before it is saved (#4007). */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string; itemId: string }> }) => {
        const { itemId, ...rest } = await params;
        const ctx = await getTenantCtx(rest, req);
        // Not behind the module: a farm without the store is answered `MODULE_OFF`.
        const { dose, unit, ...use } = StockUsePreviewQuerySchema.parse(Object.fromEntries(req.nextUrl.searchParams));
        return jsonResponse(await previewStockUse(ctx, { itemId, doseValue: dose, doseUnitKey: unit, ...use }));
    },
);
