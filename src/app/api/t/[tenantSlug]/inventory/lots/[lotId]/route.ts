import { NextRequest } from 'next/server';
import { z } from 'zod';
import { getTenantCtx } from '@/app-layer/context';
import { getLot, updateLot } from '@/app-layer/usecases/inventory';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { withValidatedBody } from '@/lib/validation/route';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { UpdateLotSchema } from '@/app-layer/schemas/inventory.schemas';

/**
 * Where a lot sits and what it cost per unit. Those two are the ONLY mutable
 * fields here — quantity changes go through the ledger (`/receive`, `/adjust`),
 * never a lot-row update, so widening this schema needs a look at the
 * single-writer invariant in `src/lib/inventory/stock-ledger.ts` first.
 *
 * `null` unassigns the lot from its bin, or takes its price away; a field left
 * out is not touched, and at least one must be there so a PATCH cannot silently
 * mean "nothing". Correcting a price values what is drawn from the lot later;
 * the movements already posted keep theirs.
 */

export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; lotId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        await assertModuleEnabled(ctx, 'INVENTORY');
        const lot = await getLot(ctx, params.lotId);
        return jsonResponse(lot);
    },
);

export const PATCH = withApiErrorHandling(
    withValidatedBody(
        UpdateLotSchema,
        async (
            req,
            { params: paramsPromise }: { params: Promise<{ tenantSlug: string; lotId: string }> },
            body,
        ) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            await assertModuleEnabled(ctx, 'INVENTORY');
            const result = await updateLot(ctx, params.lotId, body);
            return jsonResponse(result);
        },
    ),
);
