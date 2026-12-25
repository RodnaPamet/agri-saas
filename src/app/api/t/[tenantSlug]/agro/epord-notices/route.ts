import { getTenantCtx } from '@/app-layer/context';
import { createEpordNotice, listEpordNotices } from '@/app-layer/usecases/epord-notices';
import { EpordNoticeInputSchema } from '@/app-layer/schemas/epord-notice.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';

/**
 * GET  /api/t/{slug}/agro/epord-notices — the farm's ЕПОРД notices (#3620)
 * POST /api/t/{slug}/agro/epord-notices — prepare and keep one
 *
 * Agrent prepares the notice; the farmer submits it in ЕПОРД themselves.
 */
type Params = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req, { params }: Params) => {
    const ctx = await getTenantCtx(await params, req);
    return jsonResponse({ notices: await listEpordNotices(ctx) });
});

export const POST = withApiErrorHandling(
    withValidatedBody(EpordNoticeInputSchema, async (req, { params }: Params, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await createEpordNotice(ctx, body, {}, readIdempotencyKey(req)), { status: 201 });
    }),
);
