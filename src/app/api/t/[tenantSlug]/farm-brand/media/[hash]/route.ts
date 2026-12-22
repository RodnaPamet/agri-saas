/**
 * The owner's view of one public-profile image — the editor half of OD53.
 *
 *   GET /api/t/{tenantSlug}/farm-brand/media/{hash}
 *
 * The editor's preview and its photo list read uploads through here, because
 * `/api/public/media/{hash}` answers only for a hash a PUBLISHED page
 * references — and the owner has to see a photo before it is public: just
 * uploaded, on an unpublished page, or held back under an older consent.
 *
 * Same gates as every editor route: `social.public-profile` and an admin of
 * this farm. Authorisation is ownership (`readOwnFarmBrandMedia`), so another
 * farm's hash and a made-up one get the same 404.
 *
 * `private, no-cache`: behind a session, so a shared cache must not hand it
 * to someone else, and revalidated on every use, so an upload the farm has
 * since lost access to stops showing on the next request. The ETag is the
 * hash, and the 304 is answered only after the ownership read has passed.
 */
import { NextRequest } from 'next/server';
import { Readable } from 'node:stream';

import { getTenantCtx } from '@/app-layer/context';
import { readOwnFarmBrandMedia } from '@/app-layer/usecases/farm-brand-media';
import { withApiErrorHandling } from '@/lib/errors/api';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { codedNotFound } from '@/lib/errors/types';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; hash: string }> },
    ): Promise<Response> => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        await assertFeatureEnabled('social.public-profile', ctx.userId);

        const object = await readOwnFarmBrandMedia(ctx, params.hash);
        // One coded 404 for a malformed hash, another farm's, a made-up one
        // and a quarantined one alike.
        if (!object) {
            throw codedNotFound('FARM_BRAND_MEDIA_NOT_FOUND', 'That image was not found.');
        }

        const headers = {
            'Content-Type': object.mimeType,
            'Content-Length': String(object.sizeBytes),
            'Cache-Control': 'private, no-cache',
            ETag: `"${object.hash}"`,
            'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': 'inline',
        };

        const inm = req.headers.get('if-none-match');
        if (inm !== null) {
            const matches = inm
                .split(',')
                .map((candidate) => candidate.trim().replace(/^W\//, ''))
                .some((candidate) => candidate === `"${object.hash}"` || candidate === '*');
            if (matches) {
                object.stream.destroy();
                return new Response(null, { status: 304, headers });
            }
        }

        return new Response(
            Readable.toWeb(object.stream) as unknown as ReadableStream,
            { status: 200, headers },
        );
    },
);
