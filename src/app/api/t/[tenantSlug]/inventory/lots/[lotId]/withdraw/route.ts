import { getTenantCtx } from '@/app-layer/context';
import { withdrawHarvestLot } from '@/app-layer/usecases/inventory';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { WithdrawHarvestSchema } from '@/app-layer/schemas/inventory.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

export const POST = withApiErrorHandling(
    withValidatedBody(
        WithdrawHarvestSchema,
        async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string; lotId: string }> }, body) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            await assertModuleEnabled(ctx, 'INVENTORY');
            return jsonResponse(await withdrawHarvestLot(ctx, params.lotId, body.reason));
        },
    ),
);
