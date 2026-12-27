/**
 * A photo or a PDF of a laboratory's soil report into filled «Почвен анализ»
 * forms (#4012). Stores nothing; see `usecases/soil-report`.
 */
import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { scanSoilReport } from '@/app-layer/usecases/soil-report';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';
import { assertAiConsent } from '@/lib/legal/ai-consent';
import { SOIL_REPORT_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest, { params }: { params: Promise<{ tenantSlug: string }> }) => {
        const ctx = await getTenantCtx(await params, req);
        // The paper goes to the AI provider: not before this person agreed.
        await assertAiConsent(ctx.userId);
        assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));
        const form = await req.formData().catch(() => null);
        const file = form?.get('file');
        if (!(file instanceof File)) throw codedBadRequest('INVALID_BODY', 'Expected a `file`.');
        return jsonResponse(await scanSoilReport(ctx, Buffer.from(await file.arrayBuffer())), {
            headers: { 'Cache-Control': 'no-store' },
        });
    },
    { rateLimit: { config: SOIL_REPORT_LIMIT, scope: 'soil-report' } },
);
