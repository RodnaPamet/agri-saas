import type { NextRequest } from 'next/server';

import { photoHintReaderAvailable } from '@/app-layer/ai/photo-hint-availability';
import { PHOTO_HINT_MAX_BYTES, requestPhotoHint } from '@/app-layer/usecases/photo-hint';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';
import { requirePermission } from '@/lib/security/permission-middleware';
import { PHOTO_HINT_LIMIT } from '@/lib/security/rate-limit';
import { assertAiConsent } from '@/lib/legal/ai-consent';

/**
 * «Предположение на ИИ» — a cautious hint from one crop photo (P10.8, OD28).
 *
 * `GET`  → `{ available }`: whether a vision backend is configured here. A
 *          client asks before offering the camera, so a deployment without a
 *          key says so instead of failing after the farmer took the photo.
 * `POST` → multipart `photo`; answers the hint. Stores nothing — see
 *          `usecases/photo-hint.ts` for what survives the request (one spend
 *          ledger row) and what does not (the photo, the hint).
 *
 * Both are behind `ai.photo-hint` (default OFF), read per request with the
 * caller's id so a cohort rollout works. Off, both answer the flag's 404.
 *
 * `knowledge.view`, like `/knowledge/ask`: the same class of surface — a paid
 * model call per request whose answer is advisory — so the same audited
 * permission, which every role but MECHANISATOR holds.
 *
 * `PHOTO_HINT_LIMIT` (10/hour) bounds one person's burst; the farm's monthly
 * AI budget, asserted in the usecase, bounds the farm.
 */
export const GET = withApiErrorHandling(
    requirePermission('knowledge.view', async (_req: NextRequest, _routeArgs, ctx) => {
        await assertFeatureEnabled('ai.photo-hint', ctx.userId);
        return jsonResponse(
            { available: photoHintReaderAvailable() },
            { headers: { 'Cache-Control': 'no-store' } },
        );
    }),
);

export const POST = withApiErrorHandling(
    requirePermission('knowledge.view', async (req: NextRequest, _routeArgs, ctx) => {
        await assertFeatureEnabled('ai.photo-hint', ctx.userId);
        // Before any work: this request would send the person's data to the
        // external AI provider (App Store 5.1.2(i)). 403 AI_CONSENT_REQUIRED until
        // they agree — the server-side gate an older client cannot bypass.
        await assertAiConsent(ctx.userId);

        // Refuse a body the proxy would truncate, BEFORE the form is read (#3316).
        assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));

        const form = await req.formData().catch(() => null);
        if (!form) throw codedBadRequest('INVALID_BODY', 'Expected a multipart upload.');

        const file = form.get('photo');
        if (!(file instanceof File)) {
            throw codedBadRequest('INVALID_BODY', 'Expected a `photo` file.');
        }
        // Before buffering: `file.size` is the parser's number, and the
        // usecase checks the buffer again because this one is the caller's.
        if (file.size > PHOTO_HINT_MAX_BYTES) {
            throw codedBadRequest('FILE_TOO_LARGE', 'That photograph is too large.');
        }

        const hint = await requestPhotoHint(ctx, {
            bytes: Buffer.from(await file.arrayBuffer()),
        });
        // A hint is about a photo nobody kept; caching it anywhere would keep it.
        return jsonResponse(hint, { headers: { 'Cache-Control': 'no-store' } });
    }),
    { rateLimit: { config: PHOTO_HINT_LIMIT, scope: 'photo-hint' } },
);
