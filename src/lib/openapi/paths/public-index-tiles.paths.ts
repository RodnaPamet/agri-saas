/**
 * `/api/public/index-tiles/{token}/{z}/{x}/{y}` — one tile of a block's
 * satellite map layer (#3595), from our own Sentinel-2 composite.
 *
 * Its own module, as `public-media.paths.ts` is: it answers image bytes, and
 * shares only a URL prefix with the other public routes.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { NO_AUTH, op } from './helpers';

export function registerPublicIndexTilePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/public/index-tiles/{token}/{z}/{x}/{y}',
        operationId: 'getIndexTile',
        // No session — see NO_AUTH (#1843). The signed token is the credential.
        security: NO_AUTH,
        summary: 'Fetch one tile of a satellite map layer',
        description:
            'No session: the credential is the signed `token` in the path. Do not build this URL — read it as `tileUrl` from `GET /api/t/{tenantSlug}/agro/locations/{locationId}/{index}-tiles`, which issues it to a signed-in reader, and hand it to the map as an XYZ template. MapLibre and MapKit load tiles without the app’s session, which is why the URL carries its own credential, as the Earth Engine URL it replaced did.\n\n'
            + '**The token** names one farm, one block, one index and one day, and expires six hours after it was issued; ask the layer route again for a fresh one. It is in the PATH because iOS logs full request URLs, query string included.\n\n'
            + '**Answers.** 200 with a 256 × 256 PNG — the index on its colour ramp over the block’s fields, transparent elsewhere. 204 for a tile that misses the fields; draw nothing. 404 for a token that is forged, malformed or expired, and for coordinates that are not a tile; the two are deliberately indistinguishable.',
        tags: ['Public', 'Agro'],
        params: z.object({
            token: z.string().openapi({ description: 'The signed token from `tileUrl`. Opaque.' }),
            z: z.string().openapi({ description: 'Zoom, 0–22.', example: '15' }),
            x: z.string().openapi({ description: 'Tile column, 0 to 2^z − 1.', example: '18841' }),
            y: z.string().openapi({ description: 'Tile row, 0 to 2^z − 1; a `.png` suffix is accepted.', example: '11984' }),
        }),
        success: {
            status: 200,
            description: 'The tile, `Cache-Control: private, max-age=3600`.',
            content: { 'image/png': z.string().openapi({ format: 'binary' }) },
        },
        extraResponses: {
            204: { description: 'The tile misses the block’s fields: nothing to draw.' },
        },
    });
}
