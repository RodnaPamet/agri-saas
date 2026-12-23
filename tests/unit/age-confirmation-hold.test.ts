/**
 * The 18+ declaration hold, end to end from the flag to the Edge (OD33).
 *
 * Owner ruling 2026-12-21: an account that predates the declaration is asked
 * ONCE, at its next sign-in, and only while `auth.age-confirmation` is on for
 * it. This suite runs the REAL chain rather than a field copy:
 *
 *   flag row  →  `isFeatureEnabled` (the real resolver, cohorts and all)
 *             →  `buildSessionClaims` (the single claim producer)
 *             →  `agePending` on the token
 *             →  `src/middleware.ts` (the real Edge gate)
 *
 * Only Prisma and `getToken` are mocked. Asserting the claim alone would pass
 * for a claim the gate reads under another name — "a complete mechanism
 * severed at the Edge seam" is the shape this repo keeps shipping — so every
 * case crosses the middleware and asserts what a request actually gets.
 *
 * Every refusal has its control: the same request served when the flag is
 * off, or the account has declared, so a gate refusing everything cannot pass.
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
jest.mock('next-auth/jwt', () => ({
    ...jest.requireActual('next-auth/jwt'),
    getToken: (...a: unknown[]) => getToken(...a),
}));

const userFindUnique = jest.fn();
const flagFindMany = jest.fn();
const cohortFindMany = jest.fn();
jest.mock('@/lib/prisma', () => {
    const client = {
        user: {
            findUnique: (...a: unknown[]) => userFindUnique(...a),
            // `applyMembershipClaims` — no row means no memberships, which is
            // all this suite needs from it.
            findFirst: jest.fn().mockResolvedValue(null),
        },
        tenantMembership: { findFirst: jest.fn().mockResolvedValue(null) },
        featureFlag: { findMany: (...a: unknown[]) => flagFindMany(...a) },
        featureFlagCohortMember: { findMany: (...a: unknown[]) => cohortFindMany(...a) },
    };
    return { __esModule: true, default: client, prisma: client };
});

import { buildSessionClaims } from '@/auth';
import { AGE_CONFIRMATION_FLAG, MINIMUM_AGE, isAgeConfirmationPending } from '@/lib/legal/age';
import { isAgeConfirmationAllowedPath } from '@/lib/auth/guard';
import middleware from '../../src/middleware';
import { TERMS_VERSION } from '@/lib/legal/terms';

const ENV_SNAPSHOT: Record<string, string | undefined> = {
    RATE_LIMIT_MODE: process.env.RATE_LIMIT_MODE,
    RATE_LIMIT_ENABLED: process.env.RATE_LIMIT_ENABLED,
    AUTH_TEST_MODE: process.env.AUTH_TEST_MODE,
    FEATURE_FLAGS_FORCE_OFF: process.env.FEATURE_FLAGS_FORCE_OFF,
};
process.env.RATE_LIMIT_MODE = 'memory';
delete process.env.RATE_LIMIT_ENABLED;
process.env.AUTH_TEST_MODE = '0';
delete process.env.FEATURE_FLAGS_FORCE_OFF;

afterAll(() => {
    for (const [k, v] of Object.entries(ENV_SNAPSHOT)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
});

const SLUG = 'acme';
const IP = '203.0.113.46';

const GATED = {
    tenantPage: `/t/${SLUG}/dashboard`,
    tenantApi: `/api/t/${SLUG}/journal`,
    personPage: '/account/security',
    personApi: '/api/me/profile',
    accountApi: '/api/account/profile',
} as const;

/** The ways out: none of these may be refused for an outstanding declaration. */
const ALLOWED_WHILE_PENDING = [
    '/confirm-age',
    '/api/auth/confirm-age',
    '/api/auth/signout',
    '/api/auth/token/refresh',
    '/api/auth/me',
    '/accept-terms',
    '/api/auth/accept-terms',
    '/access-key',
    '/terms',
    '/privacy',
    '/cookies',
    '/dsa-contact',
    // Cancelling a requested erasure is a DELETE here, and the export is
    // Art 15 — the route out is never behind the thing it lets you escape.
    '/api/account/deletion',
    '/api/account/export',
] as const;

function req(pathname: string, method = 'GET'): NextRequest {
    return new NextRequest(`http://localhost:3000${pathname}`, {
        method,
        headers: { 'x-forwarded-for': IP },
    });
}

function baseToken(overrides: Record<string, unknown> = {}) {
    return {
        userId: 'user-1',
        tenantId: 'tenant-1',
        tenantSlug: SLUG,
        role: 'OWNER',
        memberships: [{ slug: SLUG, role: 'OWNER', tenantId: 'tenant-1' }],
        mfaPending: false,
        termsPending: false,
        accessPending: false,
        agePending: false,
        ...overrides,
    };
}

type FlagState = 'no-row' | 'disabled' | 'enabled' | 'enabled-cohort-member' | 'enabled-cohort-outsider';

function setFlag(state: FlagState) {
    const row = (enabled: boolean, cohorts: string[]) => [{ key: AGE_CONFIRMATION_FLAG, enabled, cohorts }];
    flagFindMany.mockResolvedValue(
        state === 'no-row' ? []
            : state === 'disabled' ? row(false, [])
                : state === 'enabled' ? row(true, [])
                    : row(true, ['age-pilot']),
    );
    cohortFindMany.mockResolvedValue(
        state === 'enabled-cohort-member' ? [{ cohortKey: 'age-pilot' }] : [],
    );
}

/** An account that predates the declaration: consented, let in, undeclared. */
function existingUser(ageConfirmedAt: Date | null) {
    userFindUnique.mockResolvedValue({
        email: 'farmer@example.test',
        acceptedTermsAt: new Date('2026-10-08T09:00:00Z'),
        acceptedTermsVersion: TERMS_VERSION,
        accessGrantedAt: new Date('2026-10-08T09:00:00Z'),
        ageConfirmedAt,
    });
}

/** Mint claims through the single producer, then send them through the Edge. */
async function throughTheEdge(pathname: string, method = 'GET') {
    const claims = await buildSessionClaims({
        userId: 'user-1',
        tenantId: null,
        userSessionId: 'sess-1',
        mfa: 'inherit-satisfied',
    });
    getToken.mockResolvedValue(baseToken({ agePending: claims?.agePending }));
    return { claims, res: await middleware(req(pathname, method) as never) };
}

beforeEach(() => {
    jest.clearAllMocks();
    getToken.mockReset();
    userFindUnique.mockReset();
    flagFindMany.mockReset();
    cohortFindMany.mockReset();
});

describe('§0 the population', () => {
    it('is not empty, and the age is the ruling', () => {
        console.log(`[age-gate] gated=${Object.keys(GATED).length} allowed=${ALLOWED_WHILE_PENDING.length}`);
        expect(Object.keys(GATED).length).toBeGreaterThan(0);
        expect(ALLOWED_WHILE_PENDING.length).toBeGreaterThan(0);
        expect(MINIMUM_AGE).toBe(18);
    });
});

describe('§1 flag OFF does not hold an existing account', () => {
    it.each(['no-row', 'disabled'] as const)('flag %s → served', async (state) => {
        setFlag(state);
        existingUser(null);
        const { claims, res } = await throughTheEdge(GATED.tenantApi);
        expect(claims?.agePending).toBe(false);
        expect(res.status).not.toBe(403);
        expect(res.headers.get('location') ?? '').not.toContain('/confirm-age');
    });

    it('the kill switch turns the hold off too', async () => {
        setFlag('enabled');
        existingUser(null);
        process.env.FEATURE_FLAGS_FORCE_OFF = '1';
        try {
            const { claims } = await throughTheEdge(GATED.tenantApi);
            expect(claims?.agePending).toBe(false);
        } finally {
            delete process.env.FEATURE_FLAGS_FORCE_OFF;
        }
    });
});

describe('§2 flag ON holds an existing account that has not declared', () => {
    it('ON with NO cohorts asks everybody — an API answers 403 AGE_CONFIRMATION_REQUIRED', async () => {
        setFlag('enabled');
        existingUser(null);
        const { claims, res } = await throughTheEdge(GATED.tenantApi, 'POST');
        expect(claims?.agePending).toBe(true);
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body).toEqual({ error: { code: 'AGE_CONFIRMATION_REQUIRED', message: expect.any(String) } });
    });

    it('a PAGE goes to /confirm-age carrying where it was going', async () => {
        setFlag('enabled');
        existingUser(null);
        const { res } = await throughTheEdge(GATED.tenantPage);
        const location = res.headers.get('location') ?? '';
        expect(location).toContain('/confirm-age');
        expect(location).toContain(`next=${encodeURIComponent(GATED.tenantPage)}`);
    });

    it.each(Object.entries(GATED))('%s is not served', async (_label, pathname) => {
        setFlag('enabled');
        existingUser(null);
        const { res } = await throughTheEdge(pathname);
        expect([302, 307, 403]).toContain(res.status);
    });

    it('a cohort narrows: a member is asked, an outsider is not', async () => {
        setFlag('enabled-cohort-member');
        existingUser(null);
        expect((await throughTheEdge(GATED.tenantApi)).res.status).toBe(403);

        setFlag('enabled-cohort-outsider');
        existingUser(null);
        expect((await throughTheEdge(GATED.tenantApi)).res.status).not.toBe(403);
    });

    it('CONTROL: an account that has declared is never held, flag on', async () => {
        setFlag('enabled');
        existingUser(new Date('2026-12-21T10:00:00Z'));
        const { claims, res } = await throughTheEdge(GATED.tenantApi);
        expect(claims?.agePending).toBe(false);
        expect(res.status).not.toBe(403);
    });
});

describe('§3 the ways out stay open while held', () => {
    it.each(ALLOWED_WHILE_PENDING)('%s', async (pathname) => {
        expect(isAgeConfirmationAllowedPath(pathname)).toBe(true);
        setFlag('enabled');
        existingUser(null);
        const { res } = await throughTheEdge(pathname);
        expect(res.status).not.toBe(403);
        expect(res.headers.get('location') ?? '').not.toContain('/confirm-age');
    });

    it('/confirm-age is matched exactly', () => {
        expect(isAgeConfirmationAllowedPath('/confirm-age-later')).toBe(false);
    });
});

describe('§4 isAgeConfirmationPending', () => {
    it('a declared account reads NO flag — the steady state costs nothing', async () => {
        setFlag('enabled');
        expect(await isAgeConfirmationPending('user-1', new Date())).toBe(false);
        expect(flagFindMany).not.toHaveBeenCalled();
    });

    it('fails OPEN when the flag cannot be read', async () => {
        flagFindMany.mockRejectedValue(new Error('db down'));
        cohortFindMany.mockResolvedValue([]);
        expect(await isAgeConfirmationPending('user-1', null)).toBe(false);
    });
});
