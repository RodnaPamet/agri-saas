import { NextRequest } from 'next/server';
import { indexTile } from '@/app-layer/usecases/index-tiles';
import { verifyTileToken } from '@/lib/imagery/tile-token';
import { withApiErrorHandling } from '@/lib/errors/api';

export const runtime = 'nodejs';

/**
 * GET /api/public/index-tiles/{token}/{z}/{x}/{y} — one 256² PNG of a block's
 * satellite map layer (#3595), from our own Sentinel-2 composite.
 *
 * Anonymous at the Edge and authenticated HERE, by the signed token the
 * layer route issued to a signed-in reader (`tile-token.ts`) — the shape of
 * Earth Engine's mapid URL it replaces, so MapLibre and MapKit load it with
 * no session, as they loaded Earth Engine's. A bad or expired token is a 404
 * (nothing to say about why); a tile off the fields is a 204, which both
 * clients draw as nothing.
 */
export const GET = withApiErrorHandling(
    async (_req: NextRequest, { params: paramsPromise }: { params: Promise<{ token: string; z: string; x: string; y: string }> }) => {
        const p = await paramsPromise;
        const [z, x, y] = [p.z, p.x, p.y.replace(/\.png$/, '')].map(Number);
        if (![z, x, y].every((n) => Number.isInteger(n) && n! >= 0) || z! > 22 || x! >= 2 ** z! || y! >= 2 ** z!) {
            return new Response(null, { status: 404 });
        }
        const claims = verifyTileToken(p.token);
        if (!claims) return new Response(null, { status: 404 });
        const png = await indexTile(claims, z!, x!, y!);
        if (!png) return new Response(null, { status: 204, headers: { 'Cache-Control': 'private, max-age=3600' } });
        return new Response(new Uint8Array(png), {
            status: 200,
            headers: { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=3600', 'Content-Length': String(png.length) },
        });
    },
);
