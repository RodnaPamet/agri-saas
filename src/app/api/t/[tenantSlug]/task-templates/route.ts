import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { getTaskLibrary } from '@/app-layer/usecases/task-templates';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonWithETag } from '@/lib/http/etag';

/** The task library: the standard tasks, most used first (#3656). */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        return jsonWithETag(req, await getTaskLibrary(ctx));
    },
);
