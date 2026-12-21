import { getTenantCtx } from '@/app-layer/context';
import { setRentProducePrice } from '@/app-layer/usecases/land-rent';
import { RentPriceSchema } from '@/app-layer/schemas/land-rent.schemas';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * PUT /api/t/{slug}/arenda/rent/price — the season's price per tonne for rent
 * in kind (#3636): typed by the farm, never a market price; null clears it.
 */
type Ctx = { params: Promise<{ tenantSlug: string }> };

export const PUT = withApiErrorHandling(
    withValidatedBody(RentPriceSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await setRentProducePrice(ctx, body));
    }),
);
