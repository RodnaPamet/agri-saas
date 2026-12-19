import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { previewSeuExport } from '@/app-layer/usecases/seu-export';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/agro/locations/{locationId}/exports/seu/preview
 *
 * One block's, with the block in the PATH (agrent-ios #782: iOS logs full
 * URLs, so an id in a query is an id in a device log).
 *
 * What the СЕУ pack would hold, before downloading it (#3540): how many
 * parcels and records, and which parcels ДФЗ's rules would refuse, by name.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string; locationId: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonResponse(await previewSeuExport(ctx, params.locationId));
    },
);
