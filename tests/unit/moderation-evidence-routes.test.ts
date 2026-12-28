/**
 * #3758 — the two doors onto a notice's saved copy, driven as
 * handlers. The usecase's own properties (decryption, the chain entry, the
 * text withheld when it cannot be written) are executed against a real
 * database in `tests/integration/moderation-evidence-open.test.ts` and
 * `report-media-evidence.test.ts`; this suite holds what only the ROUTES decide: who may knock, who the opening is
 * attributed to, that the Edge admits the keyed door, and `no-store`.
 */
import { Readable } from 'node:stream';

import type { NextRequest } from 'next/server';

const HEADER = 'x-platform-admin-key';
const REAL_KEY = 'q'.repeat(48); // pragma: allowlist secret -- test fixture, never a real credential

const openSpy = jest.fn();
const mediaSpy = jest.fn();
const enforceSpy = jest.fn();

function makeReq(path: string, key?: string): NextRequest {
    const headers = new Headers();
    if (key !== undefined) headers.set(HEADER, key);
    const url = new URL(`http://localhost:3000${path}`);
    return {
        method: 'GET',
        url: url.toString(),
        nextUrl: url,
        headers,
        json: async () => ({}),
    } as unknown as NextRequest;
}

type Handler = (req: NextRequest, args: { params: Promise<Record<string, string>> }) => Promise<Response>;

const EVIDENCE = {
    state: 'captured', noticeId: 'cr-1', subjectKind: 'DIRECT_MESSAGE', subjectId: 'dm-1',
    capturedAt: new Date(0), captureError: null, body: 'the reported words',
};

beforeEach(() => {
    openSpy.mockReset().mockResolvedValue(EVIDENCE);
    mediaSpy.mockReset().mockImplementation(async () => ({
        mime: 'audio/mp4', sha256: null, sizeBytes: 9, open: () => Readable.from([Buffer.from('recording')]),
    }));
    enforceSpy.mockReset().mockResolvedValue({ response: null });
});

/** The whole file, not cached, not sniffed, and no invitation to ask for pieces. */
async function expectWholeFile(res: Response) {
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('recording');
    expect(Object.fromEntries(res.headers)).toMatchObject({
        'content-type': 'audio/mp4', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-length': '9',
    });
    expect(res.headers.has('accept-ranges')).toBe(false);
}

describe('keyed door — /api/admin/moderation/notices/{noticeId}/snapshot', () => {
    function loadRoute(key: string | undefined, media = false): { GET: Handler } {
        jest.resetModules();
        jest.doMock('@/env', () => ({
            env: { PLATFORM_ADMIN_API_KEY: key, PLATFORM_ADMIN_API_KEY_PREVIOUS: undefined },
        }));
        jest.doMock('@/app-layer/usecases/moderation-evidence', () => ({
            openNoticeEvidence: (...a: unknown[]) => openSpy(...a),
            openNoticeEvidenceMedia: (...a: unknown[]) => mediaSpy(...a),
        }));
        jest.doMock('@/lib/security/rate-limit-middleware', () => ({
            enforceRateLimit: (...a: unknown[]) => enforceSpy(...a),
        }));
        return media
            ? require('@/app/api/admin/moderation/notices/[noticeId]/snapshot/media/route')
            : require('@/app/api/admin/moderation/notices/[noticeId]/snapshot/route');
    }
    const path = '/api/admin/moderation/notices/cr-1/snapshot';
    const args = { params: Promise.resolve({ noticeId: 'cr-1' }) };

    it('refuses without a key, before the limiter and before any read', async () => {
        const { GET } = loadRoute(REAL_KEY);
        const res = await GET(makeReq(path), args);
        expect(res.status).toBe(401);
        expect(openSpy).not.toHaveBeenCalled();
        expect(enforceSpy).not.toHaveBeenCalled();
        expect(await res.text()).not.toContain('the reported words');
    });

    it('refuses a wrong key', async () => {
        const { GET } = loadRoute(REAL_KEY);
        const res = await GET(makeReq(path, 'z'.repeat(48)), args);
        expect(res.status).toBe(401);
        expect(openSpy).not.toHaveBeenCalled();
    });

    it('opens under the KEY generation, with no-store', async () => {
        const { GET } = loadRoute(REAL_KEY);
        const res = await GET(makeReq(path, REAL_KEY), args);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(openSpy).toHaveBeenCalledWith({
            noticeId: 'cr-1',
            actor: { kind: 'platform-key', generation: 'current' },
        });
        expect(enforceSpy.mock.calls[0]![1]).toMatchObject({ scope: 'platform-moderation-evidence' });
    });

    it('returns the limiter refusal rather than reading', async () => {
        enforceSpy.mockResolvedValue({ response: new Response('slow down', { status: 429 }) });
        const { GET } = loadRoute(REAL_KEY);
        const res = await GET(makeReq(path, REAL_KEY), args);
        expect(res.status).toBe(429);
        expect(openSpy).not.toHaveBeenCalled();
    });

    it('serves the photo or recording on the same terms', async () => {
        const { GET } = loadRoute(REAL_KEY, true);
        expect((await GET(makeReq(`${path}/media`), args)).status).toBe(401);
        expect((await GET(makeReq(`${path}/media`, 'z'.repeat(48)), args)).status).toBe(401);
        expect(mediaSpy).not.toHaveBeenCalled();
        expect(enforceSpy).not.toHaveBeenCalled();

        const req = makeReq(`${path}/media`, REAL_KEY);
        req.headers.set('range', 'bytes=0-1');
        await expectWholeFile(await GET(req, args));
        expect(mediaSpy).toHaveBeenCalledWith({
            noticeId: 'cr-1', actor: { kind: 'platform-key', generation: 'current' },
        });
        expect(enforceSpy.mock.calls[0]![1]).toMatchObject({ scope: 'platform-moderation-evidence' });

        enforceSpy.mockResolvedValue({ response: new Response('slow down', { status: 429 }) });
        expect((await GET(makeReq(`${path}/media`, REAL_KEY), args)).status).toBe(429);
        expect(mediaSpy).toHaveBeenCalledTimes(1);
    });

    it('is admitted by the Edge — the handler is the only gate', async () => {
        jest.resetModules();
        const { isPublicPath } = jest.requireActual('@/lib/auth/guard');
        expect(isPublicPath(path)).toBe(true);
        // …and the session sibling is NOT, so it keeps the Edge's cookie check.
        expect(isPublicPath('/api/t/platform/admin/moderation/notices/cr-1/snapshot')).toBe(false);
    });
});

describe('session door — /api/t/{slug}/admin/moderation/notices/{noticeId}/snapshot', () => {
    const permissionKeys: string[] = [];
    const assertPlatformSupport = jest.fn();

    function loadRoute(extraCtx: Record<string, unknown> = {}, media = false): { GET: Handler } {
        jest.resetModules();
        jest.doMock('@/lib/security/permission-middleware', () => ({
            requirePermission:
                (key: string, handler: unknown) =>
                async (req: unknown, routeArgs: { params: Promise<unknown> }) => {
                    permissionKeys.push(key);
                    const params = await routeArgs.params;
                    return (handler as (r: unknown, a: unknown, c: unknown) => Promise<unknown>)(
                        req, { ...routeArgs, params },
                        { userId: 'u-moderator', tenantId: 't-platform', tenantSlug: 'platform', ...extraCtx },
                    );
                },
        }));
        jest.doMock('@/lib/auth/platform-support', () => ({
            assertPlatformSupport: (...a: unknown[]) => assertPlatformSupport(...a),
            isPlatformTenant: () => true,
        }));
        jest.doMock('@/app-layer/usecases/moderation-evidence', () => ({
            openNoticeEvidence: (...a: unknown[]) => openSpy(...a),
            openNoticeEvidenceMedia: (...a: unknown[]) => mediaSpy(...a),
        }));
        return media
            ? require('@/app/api/t/[tenantSlug]/admin/moderation/notices/[noticeId]/snapshot/media/route')
            : require('@/app/api/t/[tenantSlug]/admin/moderation/notices/[noticeId]/snapshot/route');
    }
    const path = '/api/t/platform/admin/moderation/notices/cr-1/snapshot';
    const args = { params: Promise.resolve({ tenantSlug: 'platform', noticeId: 'cr-1' }) };

    beforeEach(() => {
        permissionKeys.length = 0;
        assertPlatformSupport.mockReset();
    });

    it('runs admin.manage AND assertPlatformSupport, and attributes to the person', async () => {
        const { GET } = loadRoute();
        const res = await GET(makeReq(path), args);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(permissionKeys).toEqual(['admin.manage']);
        expect(assertPlatformSupport).toHaveBeenCalledTimes(1);
        expect(openSpy).toHaveBeenCalledWith({
            noticeId: 'cr-1',
            actor: { kind: 'user', userId: 'u-moderator' },
        });
    });

    it('reads nothing on a tenant that is not the platform tenant', async () => {
        const { GET } = loadRoute();
        // From the SAME module registry the route loaded, after
        // `resetModules` — an error class from another registry fails the
        // wrapper's `instanceof` and would read as a 500.
        const { codedNotFound } = require('@/lib/errors/types');
        assertPlatformSupport.mockImplementation(() => {
            throw codedNotFound('NOT_FOUND', 'Not found');
        });
        const res = await GET(makeReq(path), args);
        expect(res.status).toBe(404);
        expect(openSpy).not.toHaveBeenCalled();
    });

    it('refuses a farm API key with 403 before anything is read or recorded', async () => {
        // An `iflk_` key on the platform farm with `*` resolves to
        // `admin.manage`, and would otherwise open a private copy as
        // `user:<the key's creator>`. `openNoticeEvidence` is what reads the
        // copy AND writes the chain entry, so not calling it is both halves.
        const { GET } = loadRoute({ apiKeyId: 'ak-1' });
        const res = await GET(makeReq(path), args);
        expect(res.status).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code)
            .toBe('API_KEY_FAMILY_NOT_ENABLED');
        expect(openSpy).not.toHaveBeenCalled();
    });

    it('serves the photo or recording to a person on the platform tenant only', async () => {
        await expectWholeFile(await loadRoute({}, true).GET(makeReq(`${path}/media`), args));
        expect(permissionKeys).toEqual(['admin.manage']);
        expect(mediaSpy).toHaveBeenCalledWith({
            noticeId: 'cr-1', actor: { kind: 'user', userId: 'u-moderator' },
        });

        mediaSpy.mockClear();
        expect((await loadRoute({ apiKeyId: 'ak-1' }, true).GET(makeReq(`${path}/media`), args)).status).toBe(403);
        const { GET } = loadRoute({}, true);
        const { codedNotFound } = require('@/lib/errors/types');
        assertPlatformSupport.mockImplementation(() => { throw codedNotFound('NOT_FOUND', 'Not found'); });
        expect((await GET(makeReq(`${path}/media`), args)).status).toBe(404);
        expect(mediaSpy).not.toHaveBeenCalled();
    });
});
