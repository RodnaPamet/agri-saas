/**
 * Two farm-scoped GETs the native client calls on a BEARER cross the REAL
 * middleware exactly as they do on a cookie — P6.9 (#2774).
 *
 *   · GET /api/t/{slug}/farm-brand/prompt                      (whether to ask)
 *   · GET /api/t/{slug}/exchange/listings/{listingId}/share    (where a share points)
 *
 * Until now the second was exercised only by calling its handler directly, and
 * the first did not exist as a read. A handler test cannot see the Edge, and the
 * Edge is where a bearer has been severed before (CLAUDE.md, "an HTTP-level test
 * that crosses the middleware"). So each is asserted DIFFERENTIALLY — the same
 * claims as a cookie and as a bearer, compared to each other — the shape
 * `agri-events-console-edge` and `bearer-cookie-parity` use, plus refusals on
 * both transports so the admitted case is shown to be earned.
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

function claims(slug: string, role = 'OWNER') {
    return {
        userId: 'usr_ios',
        sub: 'usr_ios',
        tenantId: `tnt_${slug}`,
        tenantSlug: slug,
        role,
        userSessionId: 'sess_ios',
        sessionVersion: 1,
        memberships: [{ tenantId: `tnt_${slug}`, tenantSlug: slug, slug, role }],
        membershipsTruncated: false,
    };
}

function reqWith(pathname: string, headers: Record<string, string> = {}) {
    return new NextRequest(`http://localhost:3000${pathname}`, {
        method: 'GET',
        headers: { 'x-forwarded-for': '203.0.113.72', ...headers },
    });
}

async function bothTransports(pathname: string, tokenClaims: unknown) {
    getToken.mockResolvedValue(tokenClaims);
    const viaCookie = await middleware(reqWith(pathname), {} as never);
    getToken.mockResolvedValue(tokenClaims);
    const viaBearer = await middleware(
        reqWith(pathname, { authorization: 'Bearer fake.jwe.value' }),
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

const PROMPT = '/api/t/green-acres/farm-brand/prompt';
const SHARE = '/api/t/green-acres/exchange/listings/lst-1/share';

describe('preconditions — nothing here may pass vacuously', () => {
    it('no test-mode bypass is set', () => {
        expect(process.env.AUTH_TEST_MODE).not.toBe('1');
        expect(process.env.NEXT_TEST_MODE).not.toBe('1');
    });

    it.each([PROMPT, SHARE])('%s is NOT public — the Edge must authenticate it', (path) => {
        expect(isPublicPath(path)).toBe(false);
    });
});

describe.each([PROMPT, SHARE])('%s', (path) => {
    it('a member of the farm is admitted on BOTH transports, identically', async () => {
        const r = await bothTransports(path, claims('green-acres'));
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).not.toBe(401);
        expect(r.cookie.status).not.toBe(403);
        expect(r.cookie.location).toBeNull();
    });

    it('no credential is a 401 on both', async () => {
        const r = await bothTransports(path, null);
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).toBe(401);
    });

    it('a member of ANOTHER farm is refused on both', async () => {
        const r = await bothTransports(path, claims('other-farm'));
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).toBeGreaterThanOrEqual(400);
    });

    it('a revoked session is refused on both', async () => {
        const r = await bothTransports(path, { ...claims('green-acres'), error: 'SessionRevoked' });
        expect(r.bearer).toEqual(r.cookie);
        expect(r.cookie.status).toBe(401);
    });
});
