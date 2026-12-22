/**
 * GET /api/t/[tenantSlug]/evidence/files/[fileId]/download
 * 
 * Secure file download: tenant-scoped, role-gated.
 * - S3 provider: responds with 302 redirect to presigned URL
 * - Local provider: streams file with correct headers
 */
import { NextRequest, NextResponse } from 'next/server';
import { downloadEvidenceFile } from '@/app-layer/usecases/evidence';
import { withApiErrorHandling } from '@/lib/errors/api';
import { requirePermission } from '@/lib/security/permission-middleware';
import { contentDisposition } from '@/lib/http/content-disposition';

export const GET = withApiErrorHandling(requirePermission<{ tenantSlug: string; fileId: string }>('evidence.download', async (_req: NextRequest, { params }, ctx) => {
    const result = await downloadEvidenceFile(ctx, params.fileId);

    // #1343 — the sanitiser that used to live here replaced every non-ASCII
    // character with `_`, so «Фактура-2026.pdf» downloaded as
    // `_______-2026.pdf` and two invoices with different Cyrillic names
    // downloaded as the SAME filename. `contentDisposition` keeps the real
    // name in RFC 6266 `filename*` and derives a transliterated ASCII
    // fallback, which is readable rather than masked.

    // ─── S3: redirect to presigned URL ───
    if (result.mode === 'redirect') {
        return NextResponse.redirect(result.downloadUrl, {
            status: 302,
            headers: {
                'Cache-Control': 'private, no-cache, no-store',
                'X-Content-SHA256': result.sha256,
            },
        });
    }

    // ─── Local: stream file through server ───
    const nodeStream = result.stream;
    const webStream = new ReadableStream({
        start(controller) {
            nodeStream.on('data', (chunk: string | Buffer) => controller.enqueue(new Uint8Array(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))));
            nodeStream.on('end', () => controller.close());
            nodeStream.on('error', (err: Error) => controller.error(err));
        },
        cancel() {
            nodeStream.destroy();
        },
    });

    return new NextResponse(webStream, {
        status: 200,
        headers: {
            'Content-Type': result.mimeType || 'application/octet-stream',
            'Content-Disposition': contentDisposition(result.originalName),
            'Content-Length': String(result.sizeBytes),
            'X-Content-SHA256': result.sha256,
            'Cache-Control': 'private, no-cache',
        },
    });
}));
