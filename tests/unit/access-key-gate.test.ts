/* eslint-disable @typescript-eslint/no-explicit-any -- test mocks mirroring
   the terms gate's suite, whose shape this copies. */
/**
 * The access-key hold at the Edge (#3463, owner 2026-12-08).
 *
 * A new account nobody has let in carries `accessPending` and is held: a page
 * is redirected to `/access-key` with where it was going, an API route is a
 * JSON 403 `ACCESS_KEY_REQUIRED` the phone can switch on. The ways out —
 * the key route, sign-out, account deletion and export, the policy pages —
 * stay reachable, and the hold comes BEFORE the terms and AFTER MFA.
 *
 * Every refusal assertion has its control: the same path served once the
 * claim is false, so a gate refusing everything cannot pass.
 */
import { NextRequest } from 'next/server';

jest.mock('../../src/lib/rate-limit/authRateLimit', () => ({
    ...jest.requireActual('../../src/lib/rate-limit/authRateLimit'),
    checkAuthRateLimit: jest.fn().mockResolvedValue({ ok: true }),
}));
jest.mock('../../src/lib/rate-limit/apiReadRateLimit', () => ({
    ...jest.requireActual('../../src/lib/rate-limit/apiReadRateLimit'),
    checkApiReadRateLimit: jest.fn().mockResolvedValue({ ok: true }),
}));

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: any[]) => getToken(...a) }));

import middleware from '../../src/middleware';
import { isAccessKeyAllowedPath } from '../../src/lib/auth/guard';

const ENV_SNAPSHOT: Record<string, string | undefined> = {
    RATE_LIMIT_MODE: process.env.RATE_LIMIT_MODE,
    RATE_LIMIT_ENABLED: process.env.RATE_LIMIT_ENABLED,
    AUTH_TEST_MODE: process.env.AUTH_TEST_MODE,
};
process.env.RATE_LIMIT_MODE = 'memory';
delete process.env.RATE_LIMIT_ENABLED;
process.env.AUTH_TEST_MODE = '0';

afterAll(() => {
    for (const [k, v] of Object.entries(ENV_SNAPSHOT)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

const IP = '203.0.113.45';
const SLUG = 'acme';

const GATED = {
    tenantPage: `/t/${SLUG}/dashboard`,
    tenantApi: `/api/t/${SLUG}/journal`,
    personPage: '/account/security',
    personApi: '/api/me/profile',
    // The write a new account reaches for first: making its farm.
    farmCreate: '/api/me/farms',
    accountApi: '/api/account/profile',
} as const;

const ALLOWED_WHILE_PENDING = [
    '/access-key',
    '/api/auth/access-key',
    '/api/auth/signout',
    '/api/auth/token/refresh',
    '/terms',
    '/privacy',
    '/api/account/deletion',
    '/api/account/export',
] as const;

function req(pathname: string, method = 'GET'): NextRequest {
    return new NextRequest(`http://localhost:3000${pathname}`, {
        method,
        headers: { 'x-forwarded-for': IP },
    });
}

function token(overrides: Record<string, unknown> = {}) {
    return {
        userId: 'user-1',
        tenantId: 'tenant-1',
        tenantSlug: SLUG,
        role: 'OWNER',
        memberships: [{ slug: SLUG, role: 'OWNER', tenantId: 'tenant-1' }],
        mfaPending: false,
        termsPending: false,
        accessPending: false,
        ...overrides,
    };
}

beforeEach(() => getToken.mockReset());

describe('§1 the population', () => {
    it('is not empty', () => {
        console.log(`[access-gate] gated=${Object.keys(GATED).length} allowed=${ALLOWED_WHILE_PENDING.length}`);
        expect(Object.keys(GATED).length).toBeGreaterThan(0);
        expect(ALLOWED_WHILE_PENDING.length).toBeGreaterThan(0);
    });
});

describe('§2 a session owing a key is HELD', () => {
    it.each(Object.entries(GATED))('%s is not served', async (_label, pathname) => {
        getToken.mockResolvedValue(token({ accessPending: true }));
        const res = await middleware(req(pathname) as any);
        expect([302, 307, 403]).toContain(res.status);
    });

    it('a PAGE goes to /access-key carrying where it was going', async () => {
        getToken.mockResolvedValue(token({ accessPending: true }));
        const res = await middleware(req(GATED.tenantPage) as any);
        const location = res.headers.get('location') ?? '';
        expect(location).toContain('/access-key');
        expect(location).toContain(`next=${encodeURIComponent(GATED.tenantPage)}`);
    });

    it('an API route is a JSON 403 with the code the phone switches on', async () => {
        getToken.mockResolvedValue(token({ accessPending: true }));
        const res = await middleware(req(GATED.farmCreate, 'POST') as any);
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body?.error?.code).toBe('ACCESS_KEY_REQUIRED');
    });
});

describe('§3 the controls', () => {
    it.each(Object.entries(GATED))('%s is served once let in', async (_label, pathname) => {
        getToken.mockResolvedValue(token({ accessPending: false }));
        const res = await middleware(req(pathname) as any);
        expect([302, 307, 403]).not.toContain(res.status);
    });

    it.each(ALLOWED_WHILE_PENDING)('%s is not REFUSED while held', async (pathname) => {
        getToken.mockResolvedValue(token({ accessPending: true }));
        const res = await middleware(req(pathname) as any);
        expect({ path: pathname, refused: [302, 307, 403].includes(res.status) })
            .toEqual({ path: pathname, refused: false });
    });

    it('an ABSENT claim does not hold: tokens minted before keys belong to accounts the migration let in', async () => {
        getToken.mockResolvedValue(token({ accessPending: undefined }));
        const res = await middleware(req(GATED.tenantPage) as any);
        expect([302, 307, 403]).not.toContain(res.status);
    });
});

describe('§4 the order: MFA, then the key, then the terms', () => {
    it('owing a second factor too: the MFA challenge first', async () => {
        getToken.mockResolvedValue(token({ mfaPending: true, accessPending: true }));
        const res = await middleware(req(GATED.tenantPage) as any);
        expect(res.headers.get('location') ?? '').toContain('/auth/mfa');
    });

    it('owing the terms too: the key first — nothing to agree to before you are in', async () => {
        getToken.mockResolvedValue(token({ accessPending: true, termsPending: true }));
        const res = await middleware(req(GATED.tenantPage) as any);
        const location = res.headers.get('location') ?? '';
        expect(location).toContain('/access-key');
        expect(location).not.toContain('/accept-terms');
    });

    it('the allowlist exempts the MFA paths, so the gates cannot deadlock', () => {
        expect(isAccessKeyAllowedPath(`/t/${SLUG}/auth/mfa`)).toBe(true);
    });
});

describe('§5 the allowlist is not a prefix in disguise', () => {
    it('siblings sharing a spelling are NOT exempt', () => {
        expect(isAccessKeyAllowedPath('/access-keys')).toBe(false);
        expect(isAccessKeyAllowedPath('/access-key/x')).toBe(false);
        expect(isAccessKeyAllowedPath('/api/account/deletions')).toBe(false);
    });
});
