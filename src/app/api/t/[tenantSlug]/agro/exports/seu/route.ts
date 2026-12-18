import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { buildSeuExport } from '@/app-layer/usecases/seu-export';
import { SeuExportQuerySchema } from '@/app-layer/schemas/seu-export.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { contentDisposition } from '@/lib/http/content-disposition';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/t/{slug}/agro/exports/seu?locationId=…
 *
 * The СЕУ upload pack (#3540, roadmap step 7; web only): a zip of the farm's
 * (or one block's) parcels in the shapefile format ДФЗ's СЕУ itself exports,
 * checked against ДФЗ's geometry rules first. A parcel that fails is left out
 * and named in the zip's README — never repaired.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const parsed = SeuExportQuerySchema.safeParse({ locationId: req.nextUrl.searchParams.get('locationId') ?? undefined });
        if (!parsed.success) throw codedBadRequest('INVALID_BODY', 'locationId is not a block id.');
        const { zip, preview } = await buildSeuExport(ctx, parsed.data.locationId ?? null);
        const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        return new Response(new Uint8Array(zip), {
            status: 200,
            headers: {
                'Content-Type': 'application/zip',
                // Latin, and no dot but the extension's — ДФЗ's rule for the upload.
                'Content-Disposition': contentDisposition(`agrent-seu-${day}.zip`),
                'Cache-Control': 'no-store',
                'Content-Length': String(zip.length),
                'X-Agrent-Seu-Rejected': String(preview.rejected.length),
            },
        });
    },
);
