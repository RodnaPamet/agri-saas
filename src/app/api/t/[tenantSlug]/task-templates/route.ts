import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { TaskTemplateSchema } from '@/app-layer/schemas/task-template.schemas';
import { getTaskLibrary, saveTaskTemplate } from '@/app-layer/usecases/task-templates';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonWithETag } from '@/lib/http/etag';
import { withValidatedBody } from '@/lib/validation/route';
import { readIdempotencyKey } from '@/lib/http/idempotency-key';

/**
 * GET  /api/t/{slug}/task-templates — the task library: the farm's own
 *      templates, then the standard tasks, most used first (#3656)
 * POST /api/t/{slug}/task-templates — «Запази като шаблон»
 */
type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    return jsonWithETag(req, await getTaskLibrary(ctx));
});

export const POST = withApiErrorHandling(
    withValidatedBody(TaskTemplateSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        return jsonResponse(await saveTaskTemplate(ctx, body, readIdempotencyKey(req)), { status: 201 });
    }),
);
