import { getTenantCtx } from '@/app-layer/context';
import { previewEpordNotice } from '@/app-layer/usecases/epord-notices';
import { EpordNoticeInputSchema } from '@/app-layer/schemas/epord-notice.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';

/**
 * POST /api/t/{slug}/agro/epord-notices/preview — what the notice would hold
 * (#3620): the ФБ the parcels fall in, each one's area and crops, and whether
 * ЕПОРД's window is open. Nothing is stored. A POST because the parcels and
 * products do not fit a query string.
 */
type Params = { params: Promise<{ tenantSlug: string }> };

export const POST = withApiErrorHandling(
    withValidatedBody(EpordNoticeInputSchema, async (req, { params }: Params, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await previewEpordNotice(ctx, body));
    }),
);
