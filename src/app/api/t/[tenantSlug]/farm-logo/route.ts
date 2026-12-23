/**
 * /api/t/[tenantSlug]/farm-logo — the farm's own logo (#3634), the picture in
 * the phone's gold «Дом» button.
 *
 * GET    any member of the farm: the WebP bytes, or 404 (draw the Agrent icon)
 * POST   owner or admin: multipart, one part `file`, JPEG or WebP
 * DELETE owner or admin: remove it; idempotent
 *
 * Owner 2026-12-20: every member sees it, owner and admins change it.
 */
import { Readable } from 'node:stream';
import { UPLOAD_LIMIT } from '@/lib/security/rate-limit';
import type { NextRequest } from 'next/server';

import { getTenantCtx } from '@/app-layer/context';
import { assertCanAdmin } from '@/app-layer/policies/common';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import {
    FARM_LOGO_UPLOAD_MAX_BYTES,
    getFarmLogoObject,
    removeFarmLogo,
    uploadFarmLogo,
} from '@/lib/farm-identity/farm-logo';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';

type Params = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Params): Promise<Response> => {
    const ctx = await getTenantCtx(await params, req);
    const object = await getFarmLogoObject(ctx.tenantId);
    if (!object) throw codedNotFound('FARM_LOGO_NOT_FOUND', 'This farm has no logo.');

    // Revalidated on every use, answered 304 when unchanged: a replaced logo
    // shows on the next request, as the avatar's (#1953).
    const headers = {
        'Content-Type': 'image/webp',
        'Cache-Control': 'private, no-cache',
        ETag: object.etag,
    };
    const inm = req.headers.get('if-none-match');
    if (inm !== null) {
        const matches = inm
            .split(',')
            .map((candidate) => candidate.trim().replace(/^W\//, ''))
            .some((candidate) => candidate === object.etag || candidate === '*');
        if (matches) {
            object.stream.destroy();
            return new Response(null, { status: 304, headers });
        }
    }
    return new Response(Readable.toWeb(object.stream) as unknown as ReadableStream, { status: 200, headers });
});

export const POST = withApiErrorHandling(async (req: NextRequest, { params }: Params) => {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug }, req);
    assertCanAdmin(ctx);

    assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));
    const formData = await req.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
        throw codedBadRequest('FARM_LOGO_FILE_MISSING', 'Missing logo file in form data.');
    }
    if (file.size > FARM_LOGO_UPLOAD_MAX_BYTES) {
        throw codedBadRequest('FARM_LOGO_TOO_LARGE', 'That image is too large — pick a smaller one.');
    }
    const result = await uploadFarmLogo(ctx.tenantId, tenantSlug, Buffer.from(await file.arrayBuffer()));
    return jsonResponse(result, { status: 200 });
}, { rateLimit: { config: UPLOAD_LIMIT, scope: 'farm-logo-upload' } });

export const DELETE = withApiErrorHandling(async (req: NextRequest, { params }: Params) => {
    const ctx = await getTenantCtx(await params, req);
    assertCanAdmin(ctx);
    await removeFarmLogo(ctx.tenantId);
    return jsonResponse({ success: true });
});
