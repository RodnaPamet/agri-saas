/**
 * The events console's session door is reachable through the REAL middleware,
 * on a cookie AND on a bearer, identically — #3078.
 *
 * CLAUDE.md: "When you add an auth scheme that is not the session cookie, add
 * an HTTP-level test that crosses the middleware." This door adds no scheme,
 * but it is the browser's way in to a surface that until now only a key could
 * reach, and the keyed sibling is a PUBLIC path the Edge waves through. A
 * session route under `/api/t/` takes the other branch, so it gets its own
 * crossing, asserted DIFFERENTIALLY (same claims, two transports, compared to
 * each other) as `bearer-cookie-parity` does.
 *
 * What the Edge does NOT do is the platform check — it has no database and no
 * notion of which farm is the platform. So a non-platform ADMIN on their OWN
 * farm's path is ADMITTED here, on both transports, and refused by the handler
 * (`agri-events-console-routes.test.ts`, with the real `assertPlatformSupport`).
 * Both halves are asserted, because "the Edge refuses it" would be a false
 * belief about where the isolation lives.
 */
import { NextRequest } from 'next/server';

jest.mock('../../src/lib/rate-limit/authRateLimit', () => ({
    ...jest.requireActual('../../src/lib/rate-limit/authRateLimit'),
    checkAuthRateLimit: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('../../src/lib/rate-limit/apiReadRateLimit', () => ({
    ...jest.requireActual('../../src/lib/rate-limit/apiReadRateLimit'),
    checkApiReadRateLimit: jest.fn().mockResolvedValue({ allowed: true, ok: true }),
    isApiReadRateLimited: jest.fn().mockReturnValue(false),
}));

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));

import middleware from '../../src/middleware';
import { isPublicPath } from '../../src/lib/auth/guard';

const ENV_SNAPSHOT = {
    AUTH_TEST_MODE: process.env.AUTH_TEST_MODE,
    NEXT_TEST_MODE: process.env.NEXT_TEST_MODE,
};
function pinEnv() {
    process.env.AUTH_TEST_MODE = '0';
    delete process.env.NEXT_TEST_MODE;
}
pinEnv();
afterAll(() => {
    for (const [k, v] of Object.entries(ENV_SNAPSHOT)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

function claims(slug: string, role = 'ADMIN') {
    return {
        userId: 'usr_console',
        sub: 'usr_console',
        tenantId: `tnt_${slug}`,
        tenantSlug: slug,
        role,
        userSessionId: 'sess_console',
        sessionVersion: 1,
        memberships: [{ tenantId: `tnt_${slug}`, tenantSlug: slug, slug, role }],
        membershipsTruncated: false,
    };
}

function reqWith(pathname: string, method: string, headers: Record<string, string> = {}) {
    return new NextRequest(`http://localhost:3000${pathname}`, {
        method,
        headers: { 'x-forwarded-for': '203.0.113.71', ...headers },
    });
}

async function bothTransports(pathname: string, method: string, tokenClaims: unknown) {
    getToken.mockResolvedValue(tokenClaims);
    const viaCookie = await middleware(reqWith(pathname, method), {} as never);
    getToken.mockResolvedValue(tokenClaims);
    const viaBearer = await middleware(
        reqWith(pathname, method, { authorization: 'Bearer fake.jwe.value' }),
        {} as never,
    );
    return {
        cookie: { status: viaCookie.status, location: viaCookie.headers.get('location') },
        bearer: { status: viaBearer.status, location: viaBearer.headers.get('location') },
    };
}

beforeEach(() => {
    getToken.mockReset();
    pinEnv();
});

const PLATFORM = '/api/t/platform-hq/admin/agri-events';
const ITEM = '/api/t/platform-hq/admin/agri-events/ev-1';
const OTHER_FARM = '/api/t/some-farm/admin/agri-events';

describe('preconditions — nothing here may pass vacuously', () => {
    it('no test-mode bypass is set', () => {
        expect(process.env.AUTH_TEST_MODE).not.toBe('1');
        expect(process.env.NEXT_TEST_MODE).not.toBe('1');
    });

    it('the session door is NOT public — the Edge must authenticate it', () => {
        expect(isPublicPath(PLATFORM)).toBe(false);
        expect(isPublicPath(ITEM)).toBe(false);
    });

    it('the keyed door IS public, because the handler authenticates the key', () => {
        // The contrast: two doors, two Edge branches.
        expect(isPublicPath('/api/admin/agri-events')).toBe(true);
    });
});

describe('a platform-farm admin reaches the console on BOTH transports', () => {
    it.each([
        ['GET', PLATFORM],
        ['POST', PLATFORM],
        ['PATCH', ITEM],
        ['DELETE', ITEM],
    ])('%s %s', async (method, path) => {
        const r = await bothTransports(path, method, claims('platform-hq'));
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).not.toBe(401);
        expect(r.cookie.status).not.toBe(403);
    });
});

describe('refusals are transport-blind too', () => {
    it('no credential is a 401 on both', async () => {
        const r = await bothTransports(PLATFORM, 'POST', null);
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).toBe(401);
    });

    it('an ADMIN of another farm, asking for the PLATFORM path, is refused at the Edge', async () => {
        const r = await bothTransports(PLATFORM, 'POST', claims('some-farm'));
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).toBeGreaterThanOrEqual(400);
    });

    it('an ADMIN of another farm on their OWN path is admitted by the Edge — the handler 404s it', async () => {
        // The Edge cannot know which farm is the platform. This is the request
        // `assertPlatformSupport` exists for, and it reaches the handler on
        // both transports alike.
        const r = await bothTransports(OTHER_FARM, 'POST', claims('some-farm'));
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).not.toBe(401);
        expect(r.cookie.status).not.toBe(403);
    });

    it('a revoked session is refused on both', async () => {
        const r = await bothTransports(PLATFORM, 'GET', { ...claims('platform-hq'), error: 'SessionRevoked' });
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).toBe(401);
    });
});
