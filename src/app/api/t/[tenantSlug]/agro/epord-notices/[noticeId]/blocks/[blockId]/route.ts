import { getTenantCtx } from '@/app-layer/context';
import { markEpordBlockSubmitted } from '@/app-layer/usecases/epord-notices';
import { MarkEpordBlockSchema } from '@/app-layer/schemas/epord-notice.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { jsonResponse } from '@/lib/api-response';

/**
 * PATCH /api/t/{slug}/agro/epord-notices/{noticeId}/blocks/{blockId}
 *
 * One ФБ's card marked «Подадено в ЕПОРД», or the mark taken back (#3620).
 * The farmer's own statement that they submitted it; Agrent cannot see ЕПОРД.
 */
type Params = { params: Promise<{ tenantSlug: string; noticeId: string; blockId: string }> };

export const PATCH = withApiErrorHandling(
    withValidatedBody(MarkEpordBlockSchema, async (req, { params }: Params, body) => {
        const p = await params;
        const ctx = await getTenantCtx(p, req);
        return jsonResponse(await markEpordBlockSubmitted(ctx, p.noticeId, decodeURIComponent(p.blockId), body.submitted));
    }),
);
