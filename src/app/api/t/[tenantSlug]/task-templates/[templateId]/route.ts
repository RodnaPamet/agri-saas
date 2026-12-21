import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { deleteTaskTemplate } from '@/app-layer/usecases/task-templates';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';

/** DELETE /api/t/{slug}/task-templates/{templateId} — remove one of the farm's templates (#3656). */
type Ctx = { params: Promise<{ tenantSlug: string; templateId: string }> };

export const DELETE = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    return jsonResponse(await deleteTaskTemplate(ctx, p.templateId));
});
