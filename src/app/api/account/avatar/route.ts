/**
 * POST   /api/account/avatar — upload the caller's own avatar.
 * DELETE /api/account/avatar — remove the caller's own avatar.
 *
 * Self-service (avatar roadmap P3): both act ONLY on the
 * authenticated session user — there is no userId parameter, so one
 * user can never write another's avatar. Account-level, not
 * tenant-scoped; no `requirePermission` (mirrors `/api/auth/change-password`).
 *
 * The image arrives as a JPEG or a WebP and the SERVER resizes, strips
 * metadata and re-encodes it (#1903). It used to arrive already
 * canvas-processed, which refused every photo an iPhone takes: iOS decodes
 * WebP but has no encoder for it. Doing the work here puts the privacy
 * guarantee — EXIF and GPS gone — on one code path for every client instead
 * of on the web canvas being the only path that meets it.
 */
import type { NextRequest } from 'next/server';
import { UPLOAD_LIMIT } from '@/lib/security/rate-limit';

import { getUserCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { codedBadRequest } from '@/lib/errors/types';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';
import {
    uploadOwnAvatar,
    removeOwnAvatar,
    AVATAR_UPLOAD_MAX_BYTES,
} from '@/lib/account/avatar';

export const POST = withApiErrorHandling(async (req: NextRequest) => {
    // `getUserCtx`, not `auth()` (#1579). It refuses three callers this route
    // used to answer: an `iflk_` API key presented as a person credential
    // (which must not be served as the cookie's user), an MFA-pending session,
    // and — on a social surface — the operator-only persona. This is an
    // `account` surface, so a MECHANISATOR is correctly NOT refused.
    const ctx = await getUserCtx(req);

    // Refuse a body the proxy would truncate, BEFORE the form is read
    // (#3316). Past `proxyClientMaxBodySize` Next ends the stream rather
    // than refusing, so `formData()` throws on a partial body and the
    // uploader got a generic 500 for a file the server never saw.
    assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));

    const formData = await req.formData();
    const file = formData.get('file');
    if (!(file instanceof File)) {
        throw codedBadRequest('AVATAR_FILE_MISSING', 'Missing avatar file in form data.');
    }
    // Reject oversized payloads before buffering them into memory. The
    // UPLOAD cap, not the stored one: since #1903 the server re-encodes, so
    // what arrives is larger than what is kept and checking the stored cap
    // here would refuse every phone photo before it was shrunk.
    if (file.size > AVATAR_UPLOAD_MAX_BYTES) {
        throw codedBadRequest(
            'AVATAR_TOO_LARGE',
            'That image is too large — pick a smaller photo.',
        );
    }

    const buf = Buffer.from(await file.arrayBuffer());
    const result = await uploadOwnAvatar(ctx.userId, buf);
    return jsonResponse(result, { status: 200 });
}, { rateLimit: { config: UPLOAD_LIMIT, scope: 'avatar-upload' } });

export const DELETE = withApiErrorHandling(async (req: NextRequest) => {
    // `getUserCtx`, not `auth()` (#1579). It refuses three callers this route
    // used to answer: an `iflk_` API key presented as a person credential
    // (which must not be served as the cookie's user), an MFA-pending session,
    // and — on a social surface — the operator-only persona. This is an
    // `account` surface, so a MECHANISATOR is correctly NOT refused.
    const ctx = await getUserCtx(req);

    await removeOwnAvatar(ctx.userId);
    return jsonResponse({ success: true });
});
