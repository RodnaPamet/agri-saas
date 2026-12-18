import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { previewSeuExport } from '@/app-layer/usecases/seu-export';
import { SeuExportQuerySchema } from '@/app-layer/schemas/seu-export.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

/**
 * GET /api/t/{slug}/agro/exports/seu/preview?locationId=…
 *
 * What the СЕУ pack would hold, before downloading it (#3540): how many
 * parcels and records, and which parcels ДФЗ's rules would refuse, by name.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const parsed = SeuExportQuerySchema.safeParse({ locationId: req.nextUrl.searchParams.get('locationId') ?? undefined });
        if (!parsed.success) throw codedBadRequest('INVALID_BODY', 'locationId is not a block id.');
        return jsonResponse(await previewSeuExport(ctx, parsed.data.locationId ?? null));
    },
);
