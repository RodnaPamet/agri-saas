import type { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { getListingShareTarget } from '@/app-layer/usecases/exchange';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * Where a shared listing points — #2772.
 *
 *   GET → `{ listingId, farm, url }`, or 404 `LISTING_NOT_FOUND`.
 *
 * A READ, asked at the moment the share kit opens rather than derived from the
 * listing the screen already holds, because the screen's copy can be stale and
 * two rules have to be true NOW: the caller's farm is not PAST_DUE-restricted
 * from the exchange, and the listing is in none of its hidden states — both
 * enforced in `getListingShareTarget`, the second in the repository `where`.
 *
 * `url` is the SELLER's public farm page, or null: a listing has no public
 * page of its own, and a tenant-scoped exchange link opens only for the
 * sharer's colleagues. The listing's text is composed by the client in the
 * reader's language; this route deliberately returns no prose.
 */
export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; listingId: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        await assertModuleEnabled(ctx, 'EXCHANGE');
        return jsonResponse(await getListingShareTarget(ctx, params.listingId));
    },
);
