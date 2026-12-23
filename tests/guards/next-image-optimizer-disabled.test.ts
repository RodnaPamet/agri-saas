/**
 * The Next image optimizer stays OFF — #3802.
 *
 * `/_next/image?url=/api/public/media/{hash}` fetched a public image
 * server-side and cached its own copy for the upstream max-age, outside the
 * routes that decide whether an image is still public. A logo withdrawn by
 * its owner, taken down by a moderator or removed by an erasure therefore
 * stayed reachable for up to a year, also after a restart. The middleware
 * matcher skips `_next/image`, so nothing could refuse it there.
 *
 * With `images.unoptimized` the server answers that path 404 before it
 * fetches anything (`next-server.js`: `loader !== 'default' ||
 * unoptimized` → `render404`). The config is LOADED here, not grepped, so a
 * spread or a wrapper that drops the key is caught too.
 */
import path from 'node:path';

describe('the Next image optimizer is disabled', () => {
    it('next.config.js resolves to images.unoptimized === true', () => {
        // Evaluated, not read: the config is CommonJS behind a wrapper.
        const config = jest.requireActual<{ images?: { unoptimized?: boolean } }>(
            path.join(process.cwd(), 'next.config.js'),
        );
        expect(config.images?.unoptimized).toBe(true);
    });

    it('the installed Next still refuses /_next/image when unoptimized — the mechanism this relies on', () => {
        // A positive control on the dependency: if a Next release stops
        // answering 404 for an unoptimized config, the setting above would
        // no longer close the hole and this fails on the bump.
        const fs = jest.requireActual<typeof import('node:fs')>('node:fs');
        const server = fs.readFileSync(
            path.join(process.cwd(), 'node_modules/next/dist/server/next-server.js'),
            'utf8',
        );
        expect(server).toMatch(
            /imagesConfig\.loader !== 'default' \|\| imagesConfig\.unoptimized\)\s*\{\s*await this\.render404\(req, res\);/,
        );
    });
});
