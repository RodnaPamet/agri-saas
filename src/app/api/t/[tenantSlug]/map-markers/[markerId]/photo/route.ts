/**
 * POST /api/t/{slug}/map-markers/{markerId}/photo — attach (or replace) the
 *      marker's photo, multipart `file` (#3661)
 * GET  — its bytes, through `downloadFarmMarkerPhoto`'s AV egress gate
 */
import { NextRequest, NextResponse } from 'next/server';
import { UPLOAD_LIMIT } from '@/lib/security/rate-limit';

import { getTenantCtx } from '@/app-layer/context';
import { attachFarmMarkerPhoto, downloadFarmMarkerPhoto } from '@/app-layer/usecases/farm-markers';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { assertRequestBodyWithinProxyLimit } from '@/lib/http/upload-body-limit';

type Ctx = { params: Promise<{ tenantSlug: string; markerId: string }> };

export const POST = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    assertRequestBodyWithinProxyLimit(req.headers.get('content-length'));
    const formData = await req.formData();
    const file = formData.get('file');
    if (!file || !(file instanceof File)) {
        throw codedBadRequest('FILE_REQUIRED', 'A file is required.');
    }
    return jsonResponse(await attachFarmMarkerPhoto(ctx, p.markerId, file), { status: 201 });
}, { rateLimit: { config: UPLOAD_LIMIT, scope: 'marker-photo-upload' } });

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const p = await params;
    const ctx = await getTenantCtx(p, req);
    const result = await downloadFarmMarkerPhoto(ctx, p.markerId);

    const nodeStream = result.stream;
    const webStream = new ReadableStream({
        start(controller) {
            nodeStream.on('data', (chunk: string | Buffer) =>
                controller.enqueue(new Uint8Array(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))),
            );
            nodeStream.on('end', () => controller.close());
            nodeStream.on('error', (err: Error) => controller.error(err));
        },
        cancel() {
            nodeStream.destroy();
        },
    });
    const headers: Record<string, string> = {
        'Content-Type': result.contentType,
        // A farm's own field photo: never in a shared cache.
        'Cache-Control': 'private, no-store',
    };
    if (result.sizeBytes != null) headers['Content-Length'] = String(result.sizeBytes);
    return new NextResponse(webStream, { status: 200, headers });
});
