import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { buildTerminalExport } from '@/app-layer/usecases/terminal-export';
import { withApiErrorHandling } from '@/lib/errors/api';
import { TERMINAL_EXPORT_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';
import { contentDisposition } from '@/lib/http/content-disposition';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * GET /api/t/{slug}/agro/locations/{locationId}/exports/terminal
 *
 * One block's, with the block in the PATH (agrent-ios #782: iOS logs full
 * URLs, so an id in a query is an id in a device log).
 *
 * The GPS-terminal pack (#3540, target 2; web, and the phone since agrent-ios #782): the farm's (or one
 * block's) parcel boundaries and an AB line per parcel, as plain WGS84
 * shapefiles a guidance terminal imports from USB.
 */
export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string; locationId: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        // Inline: the wrapper's `rateLimit` option does not apply to a GET.
        const limited = await enforceRateLimit(req, {
            scope: 'terminal-export',
            config: TERMINAL_EXPORT_LIMIT,
            userId: ctx.userId,
        });
        if (limited.response) return limited.response;
        const pack = await buildTerminalExport(ctx, params.locationId);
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
