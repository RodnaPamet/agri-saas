/**
 * Both farm-media routes revalidate on every use — #3802.
 *
 * The bytes behind a hash never change, but whether they may be SERVED does:
 * an owner removing a logo, a moderator taking a page down and an erasure all
 * end publication. Until #3802 the public route answered `immutable` for a
 * year, so every cache that had a withdrawn logo went on serving it.
 *
 * So: `no-cache` (public / private), the hash as a strong ETag, and the 304
 * answered only AFTER the authorising read — a revalidation of a withdrawn
 * image is the 404, never a 304.
 */
import { Readable } from 'node:stream';

const resolvePublicMediaMock = jest.fn();
const readOwnMock = jest.fn();
jest.mock('@/app-layer/usecases/public-farm-media', () => ({
    resolvePublicMedia: (...a: unknown[]) => resolvePublicMediaMock(...a),
}));
jest.mock('@/app-layer/usecases/farm-brand-media', () => ({
    readOwnFarmBrandMedia: (...a: unknown[]) => readOwnMock(...a),
}));
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('@/app-layer/context', () => ({
    getTenantCtx: jest.fn().mockResolvedValue({ tenantId: 't1', userId: 'u1', role: 'ADMIN' }),
}));

import { NextRequest } from 'next/server';
import { GET as publicGET } from '@/app/api/public/media/[hash]/route';
import { GET as ownerGET } from '@/app/api/t/[tenantSlug]/farm-brand/media/[hash]/route';

const HASH = 'a'.repeat(64);
const object = () => ({
    stream: Readable.from([Buffer.from('img')]),
    mimeType: 'image/png',
    sizeBytes: 3,
    hash: HASH,
});

function publicCall(inm?: string) {
    const req = new NextRequest(`http://localhost/api/public/media/${HASH}`, {
        headers: inm ? { 'if-none-match': inm } : {},
    });
    return publicGET(req, { params: Promise.resolve({ hash: HASH }) });
}
function ownerCall(inm?: string) {
    const req = new NextRequest(`http://localhost/api/t/acme/farm-brand/media/${HASH}`, {
        headers: inm ? { 'if-none-match': inm } : {},
    });
    return ownerGET(req, { params: Promise.resolve({ tenantSlug: 'acme', hash: HASH }) });
}

beforeEach(() => {
    resolvePublicMediaMock.mockReset();
    readOwnMock.mockReset();
});

describe.each([
    ['public', publicCall, resolvePublicMediaMock, 'public, no-cache'],
    ['owner', ownerCall, readOwnMock, 'private, no-cache'],
] as const)('the %s media route', (_name, call, read, cacheControl) => {
    it(`answers ${cacheControl} with the hash as a strong ETag — never immutable`, async () => {
        read.mockResolvedValue(object());
        const res = await call();
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe(cacheControl);
        expect(res.headers.get('cache-control')).not.toMatch(/immutable|max-age/);
        expect(res.headers.get('etag')).toBe(`"${HASH}"`);
    });

    it('answers 304 to a matching revalidation while the image is still servable', async () => {
        read.mockResolvedValue(object());
        const res = await call(`"${HASH}"`);
        expect(res.status).toBe(304);
        expect(res.headers.get('cache-control')).toBe(cacheControl);
    });

    it('answers 404 — not 304 — to a revalidation once the image is withdrawn', async () => {
        read.mockResolvedValue(null);
        const res = await call(`"${HASH}"`);
        expect(res.status).toBe(404);
        expect(read).toHaveBeenCalled();
    });
});
