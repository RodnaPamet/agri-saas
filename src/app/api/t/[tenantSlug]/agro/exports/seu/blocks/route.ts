import { getTenantCtx } from '@/app-layer/context';
import { buildSeuBlocks } from '@/app-layer/usecases/seu-export';
import { SeuBlocksBodySchema } from '@/app-layer/schemas/seu-export.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { contentDisposition } from '@/lib/http/content-disposition';
import { withValidatedBody } from '@/lib/validation/route';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * POST /api/t/{slug}/agro/exports/seu/blocks
 *
 * The СЕУ upload pack for МЗХ physical blocks selected on the orthophoto map
 * (#3629): the ФБ as the client drew them, checked and measured as a parcel
 * is, in the same shapefile. The selection rides in the BODY — the phone logs
 * full URLs.
 */
export const POST = withApiErrorHandling(
    withValidatedBody(
        SeuBlocksBodySchema,
        async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }, body) => {
            const params = await paramsPromise;
            const ctx = await getTenantCtx(params, req);
            const { zip, preview } = await buildSeuBlocks(ctx, body.blocks);
            const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
            return new Response(new Uint8Array(zip), {
                status: 200,
                headers: {
                    'Content-Type': 'application/zip',
                    // Latin, and no dot but the extension's — ДФЗ's rule for the upload.
                    'Content-Disposition': contentDisposition(`agrent-seu-fb-${day}.zip`),
                    'Cache-Control': 'no-store',
                    'Content-Length': String(zip.length),
                    'X-Agrent-Seu-Rejected': String(preview.rejected.length),
                },
            });
        },
    ),
);
