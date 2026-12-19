import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { buildSeuExport } from '@/app-layer/usecases/seu-export';
import { withApiErrorHandling } from '@/lib/errors/api';
import { contentDisposition } from '@/lib/http/content-disposition';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/t/{slug}/agro/locations/{locationId}/exports/seu
 *
 * One block's, with the block in the PATH (agrent-ios #782: iOS logs full URLs, so an
 * id in a query is an id in a device log). Otherwise as
 * `/agro/exports/…?locationId=`.
 *
 * The СЕУ upload pack (#3540, roadmap step 7; web, and the phone since agrent-ios #782): a zip of the farm's
 * (or one block's) parcels in the shapefile format ДФЗ's СЕУ itself exports,
 * checked against ДФЗ's geometry rules first. A parcel that fails is left out
 * and named in the zip's README — never repaired.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string; locationId: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const { zip, preview } = await buildSeuExport(ctx, params.locationId);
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
