import { getTenantCtx } from '@/app-layer/context';
import { receiveDelivery } from '@/app-layer/usecases/stock-receipt';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';
import { ReceiveDeliverySchema } from '@/app-layer/schemas/inventory.schemas';

/**
 * A delivery: the product, its lot, the stock and — when asked — the purchase,
 * in one transaction. The costs module is asked for in the usecase and only
 * when the purchase is recorded, so a farm without «Разходи» can still receive.
 */
export const POST = withApiErrorHandling(
    withValidatedBody(
        ReceiveDeliverySchema,
        async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }, body) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            await assertModuleEnabled(ctx, 'INVENTORY');
            const receipt = await receiveDelivery(ctx, body, readIdempotencyKey(req));
            return jsonResponse(receipt, { status: 201 });
        },
    ),
);
