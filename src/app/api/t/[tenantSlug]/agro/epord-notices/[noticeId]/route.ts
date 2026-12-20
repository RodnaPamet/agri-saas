import { getTenantCtx } from '@/app-layer/context';
import { deleteEpordNotice, getEpordNotice } from '@/app-layer/usecases/epord-notices';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';

/** GET / DELETE /api/t/{slug}/agro/epord-notices/{noticeId} (#3620). */
type Params = { params: Promise<{ tenantSlug: string; noticeId: string }> };

export const GET = withApiErrorHandling(async (req, { params }: Params) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse(await getEpordNotice(ctx, p.noticeId));
});

export const DELETE = withApiErrorHandling(async (req, { params }: Params) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse(await deleteEpordNotice(ctx, p.noticeId));
});
