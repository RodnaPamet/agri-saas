/**
 * Which form an attached photo or PDF belongs to (#3898).
 *
 * `POST` multipart: `file`, and `words`, what the farmer wrote with it. The
 * answer is one word and the forms this person has for such a file. Nothing is
 * stored and nothing is read out of the file: see `usecases/file-kind`.
 *
 * The gates are `assistant/stream`'s, as dictation's are, and for the same
 * reason there is no `requirePermission`: whoever may use the conversation may
 * attach to it, and each form the answer leads to asks for its own right.
 */
import { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { FILE_KIND_MAX_BYTES, recogniseFile } from '@/app-layer/usecases/file-kind';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest, codedForbidden } from '@/lib/errors/types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';
import { assertAiConsent } from '@/lib/legal/ai-consent';
import { FILE_KIND_LIMIT } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

export const POST = withApiErrorHandling(
    async (req: NextRequest, routeArgs: { params: Promise<{ tenantSlug: string }> }) => {
        const { tenantSlug } = await routeArgs.params;
        const ctx = await getTenantCtx({ tenantSlug }, req);
        await assertFeatureEnabled('assistant.enabled', ctx.userId);
        // The agreement is a person's; a key is nobody.
        if (ctx.apiKeyId) {
            throw codedForbidden(
                'API_KEY_FAMILY_NOT_ENABLED',
                'API keys cannot be used for "assistant". That surface has not been enabled for key access.',
                { resource: 'assistant' },
            );
        }
        await assertAiConsent(ctx.userId);

        assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));
        const form = await req.formData().catch(() => null);
        const file = form?.get('file');
        if (!(file instanceof File)) throw codedBadRequest('INVALID_BODY', 'Expected a `file`.');
        if (file.size > FILE_KIND_MAX_BYTES) {
            throw codedBadRequest('FILE_TOO_LARGE', 'That file is too large.', { maxBytes: String(FILE_KIND_MAX_BYTES) });
        }
        const words = form?.get('words');

        return jsonResponse(
            await recogniseFile(ctx, {
                bytes: Buffer.from(await file.arrayBuffer()),
                words: typeof words === 'string' ? words : '',
            }),
            { headers: { 'Cache-Control': 'no-store' } },
        );
    },
    { rateLimit: { config: FILE_KIND_LIMIT, scope: 'file-kind' } },
);
