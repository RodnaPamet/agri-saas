import { getTenantCtx } from '@/app-layer/context';
import { previewSeuBlocks } from '@/app-layer/usecases/seu-export';
import { SeuBlocksBodySchema } from '@/app-layer/schemas/seu-export.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { withValidatedBody } from '@/lib/validation/route';

/**
 * POST /api/t/{slug}/agro/exports/seu/blocks/preview
 *
 * What the СЕУ pack for the selected ФБ would hold, and which outlines ДФЗ's
 * rules would refuse (#3629). The selection in the body, as the pack's.
 */
export const POST = withApiErrorHandling(
    withValidatedBody(
        SeuBlocksBodySchema,
        async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }, body) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            return jsonResponse(await previewSeuBlocks(ctx, body.blocks));
        },
    ),
);
