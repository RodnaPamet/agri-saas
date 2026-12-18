import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { buildTerminalExport } from '@/app-layer/usecases/terminal-export';
import { SeuExportQuerySchema } from '@/app-layer/schemas/seu-export.schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { contentDisposition } from '@/lib/http/content-disposition';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/t/{slug}/agro/exports/terminal?locationId=…
 *
 * The GPS-terminal pack (#3540, target 2; web only): the farm's (or one
 * block's) parcel boundaries and an AB line per parcel, as plain WGS84
 * shapefiles a guidance terminal imports from USB.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const parsed = SeuExportQuerySchema.safeParse({ locationId: req.nextUrl.searchParams.get('locationId') ?? undefined });
        if (!parsed.success) throw codedBadRequest('INVALID_BODY', 'locationId is not a block id.');
        const pack = await buildTerminalExport(ctx, parsed.data.locationId ?? null);
        const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        return new Response(new Uint8Array(pack.zip), {
            status: 200,
            headers: {
                'Content-Type': 'application/zip',
                'Content-Disposition': contentDisposition(`agrent-gps-${day}.zip`),
                'Cache-Control': 'no-store',
                'Content-Length': String(pack.zip.length),
            },
        });
    },
);
