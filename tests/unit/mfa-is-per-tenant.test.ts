/**
 * The second factor is owed per FARM, not per session.
 *
 * `mfaPending` was one boolean, and the sign-in path computed it against the
 * session's PRIMARY tenant (`src/auth.ts`: `const activeTenantId =
 * token.tenantId ?? null`). The policy is per farm. So a member of farm A
 * (MFA off, primary) and farm B (REQUIRED) carried "nothing owed" and reached
 * `/t/B/…` without B's factor — on the web as much as on a phone, since the
 * phone only changes the slug in the URL.
 *
 * Both gates read that one boolean and neither could tell the farms apart:
 * this middleware block, and `getTenantCtx`, which had no MFA check at all
 * (the only one lived in `getUserCtx`).
 *
 * The REDIRECT was already per-path — `segments.indexOf('t')` — so only the
 * DECISION was wrong. Worth stating because it is the half that looks right
 * when you read the block.
 *
 * Found by agrent-ios; zero live exposure when fixed (no farm had a policy
 * set), which is why it is a separate change rather than a scramble.
 */
import { NextRequest } from 'next/server';

// Spread the real modules. `mfa-gate-enforced.test.ts` replaces these
// barrels wholesale and gets away with it because every case it drives is HELD
// by the MFA gate and never reaches further into the middleware. This file has
// pass-through cases, which do — and a partial mock then throws
// `isApiReadRateLimited is not a function` from line 577, which presents as
// "the gate redirected" rather than as a broken fixture.
jest.mock('../../src/lib/rate-limit/authRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('../../src/lib/rate-limit/authRateLimit'),
    authRateLimit: () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));
jest.mock('../../src/lib/rate-limit/apiReadRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('../../src/lib/rate-limit/apiReadRateLimit'),
    checkApiReadRateLimit: async () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));

import middleware from '../../src/middleware';

/**
 * A member of TWO farms: `acme-corp` is primary and owes nothing, `globex`
 * requires a factor that has not been presented.
 *
 * `slug` and not `tenantSlug` inside `memberships` — the jwt callback builds
 * `{ slug, role, tenantId }`, and getting it wrong makes every tenant request
 * fail the tenant-ACCESS gate with its own 403, which is indistinguishable by
 * status from the MFA refusal this file is about.
 */
function twoFarmToken(overrides: Record<string, unknown> = {}) {
    return {
        userId: 'usr_1',
        sub: 'usr_1',
        tenantId: 'tnt_acme',
        tenantSlug: 'acme-corp',
        role: 'ADMIN',
        userSessionId: 'sess_1',
        memberships: [
            { tenantId: 'tnt_acme', slug: 'acme-corp', role: 'ADMIN' },
            { tenantId: 'tnt_globex', slug: 'globex', role: 'EDITOR' },
        ],
        // The primary farm owes nothing, which is what made the old boolean
        // false and the whole thing pass.
        mfaPending: true,
        mfaPendingTenantIds: ['tnt_globex'],
        ...overrides,
    };
}

/**
 * The `NextFetchEvent` the middleware never touches.
 *
 * Derived from the function's own signature rather than cast to `any`: a
 * file-level `eslint-disable` for `no-explicit-any` suppressed the rule for
 * all eleven call sites below, and `scripts/lint-ceiling.ts` counts a
 * suppression exactly like a warning — +11 against a ceiling of 1586. Its
 * message is the right instruction: "Fix the finding, or raise this ceiling
 * explicitly in the diff and say why." There was nothing here worth raising a
 * ceiling for.
 */
const NO_EVENT = {} as unknown as Parameters<typeof middleware>[1];

const req = (pathname: string) =>
    new NextRequest(`http://localhost:3000${pathname}`, { method: 'GET' });

beforeEach(() => getToken.mockReset());

describe('a factor owed by one farm does not travel to another', () => {
    it('HOLDS a page request for the farm that owes one', async () => {
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/t/globex/dashboard'), NO_EVENT);
        expect([302, 307]).toContain(res.status);
        expect(res.headers.get('location')).toContain('/t/globex/auth/mfa');
    });

    it('HOLDS the farm that owes one even when the SESSION flag says otherwise', async () => {
        // THE regression test, and the only one that fails on the old code.
        //
        // `mfaPending: false` is exactly what the bug produced: the flag was
        // computed against the PRIMARY tenant, acme-corp, which owes nothing.
        // The old gate read that single boolean, so `/t/globex/…` sailed
        // through without globex's factor.
        //
        // The other cases in this file carry `mfaPending: true` and so are
        // held by the old code too, by accident — they prove the gate is
        // per-tenant, not that it closes the hole. This one is the difference,
        // and I did not have it until a mutation showed the others passing
        // with the fix reverted.
        getToken.mockResolvedValue(
            twoFarmToken({ mfaPending: false, mfaPendingTenantIds: ['tnt_globex'] }),
        );
        const res = await middleware(req('/t/globex/dashboard'), NO_EVENT);
        expect([302, 307]).toContain(res.status);
        expect(res.headers.get('location')).toContain('/t/globex/auth/mfa');
    });

    it('and still lets the primary farm through in that same state', async () => {
        // The pair: holding globex must not cost acme-corp, or the fix is a
        // blanket hold wearing a per-tenant shape.
        getToken.mockResolvedValue(
            twoFarmToken({ mfaPending: false, mfaPendingTenantIds: ['tnt_globex'] }),
        );
        const res = await middleware(req('/t/acme-corp/dashboard'), NO_EVENT);
        expect([302, 307]).not.toContain(res.status);
        expect(res.status).not.toBe(403);
    });

    it('HOLDS an API request for that farm, with the code', async () => {
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/api/t/globex/tasks'), NO_EVENT);
        expect(res.status).toBe(403);
        expect(JSON.stringify(await res.json())).toContain('MFA_REQUIRED');
    });

    it('LETS THROUGH the farm that owes nothing', async () => {
        // The half that makes this a per-tenant gate rather than a blanket
        // one. Without it, fixing the hole would hold every farm the moment
        // any farm enabled MFA.
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/t/acme-corp/dashboard'), NO_EVENT);
        expect([302, 307]).not.toContain(res.status);
        expect(res.status).not.toBe(403);
    });

    it('still HOLDS a person path, which has no farm to test', async () => {
        // No slug, so nothing to look up: a factor owed anywhere holds it.
        // That is the session a stolen first factor produces, and somebody's
        // own account is what it is most useful against (P1.6).
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/api/me/farms'), NO_EVENT);
        expect(res.status).toBe(403);
    });
});

describe('the gate holds when it cannot see the whole picture', () => {
    const loc = (res: Response) => {
        const u = new URL(res.headers.get('location') ?? 'http://x/');
        return `${u.pathname}${u.search}`;
    };

    // `MAX_JWT_MEMBERSHIPS` is 50, so a person in more farms than that has an
    // incomplete `memberships` claim. The owed LIST is read from the database
    // for every farm, so it is complete; only slugs past the cap are unknown.
    it('past the cap, a listed farm that owes nothing is not held', async () => {
        getToken.mockResolvedValue(twoFarmToken({ membershipsTruncated: true, mfaPendingTenantIds: [], mfaPending: true }));
        const res = await middleware(req('/t/acme-corp/dashboard'), NO_EVENT);
        expect(res.headers.get('location') ?? '').not.toContain('/auth/mfa');
    });

    it('past the cap, a listed farm that owes is held', async () => {
        getToken.mockResolvedValue(twoFarmToken({ membershipsTruncated: true }));
        const res = await middleware(req('/t/globex/dashboard'), NO_EVENT);
        expect(loc(res)).toBe('/t/globex/auth/mfa?next=%2Ft%2Fglobex%2Fdashboard');
    });

    it('past the cap, the owing farm the claim cannot map is held by its slug', async () => {
        getToken.mockResolvedValue(
            twoFarmToken({ membershipsTruncated: true, mfaPendingTenantIds: ['tnt_far'], mfaOwingSlug: 'far-farm' }),
        );
        const res = await middleware(req('/t/far-farm/dashboard'), NO_EVENT);
        expect(loc(res)).toBe('/t/far-farm/auth/mfa?next=%2Ft%2Ffar-farm%2Fdashboard');
    });

    it('past the cap, another unmapped farm is left to the server check', async () => {
        getToken.mockResolvedValue(
            twoFarmToken({ membershipsTruncated: true, mfaPendingTenantIds: ['tnt_far'], mfaOwingSlug: 'far-farm' }),
        );
        const res = await middleware(req('/t/other-far-farm/dashboard'), NO_EVENT);
        expect(res.headers.get('location') ?? '').not.toContain('/auth/mfa');
    });

    it('past the cap with NO list (an old cookie), the session-wide flag holds', async () => {
        getToken.mockResolvedValue(
            twoFarmToken({ membershipsTruncated: true, mfaPendingTenantIds: undefined, mfaPending: true }),
        );
        const res = await middleware(req('/t/acme-corp/dashboard'), NO_EVENT);
        expect([302, 307]).toContain(res.status);
        expect(loc(res)).toContain('/auth/mfa');
    });

    it('falls back for a session minted before the claim existed', async () => {
        // An old cookie has no list at all. It keeps the primary-tenant
        // behaviour it already had rather than being released.
        const { mfaPendingTenantIds, ...legacy } = twoFarmToken();
        void mfaPendingTenantIds;
        getToken.mockResolvedValue(legacy);
        const res = await middleware(req('/t/globex/dashboard'), NO_EVENT);
        expect([302, 307]).toContain(res.status);
    });

    it('falls back when the path slug is not in memberships', async () => {
        // An unmappable slug is the same situation as a truncated list: the
        // tenant-access gate will refuse it anyway, but this block must not be
        // the one that lets it past.
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/t/unknown-farm/dashboard'), NO_EVENT);
        expect(res.status).not.toBe(200);
    });
});

describe('the challenge page stays reachable', () => {
    it('does not redirect the challenge page itself', async () => {
        // Otherwise the hold is a loop.
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/t/globex/auth/mfa'), NO_EVENT);
        expect([302, 307]).not.toContain(res.status);
    });

    it('does not redirect the enrolment page', async () => {
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/t/globex/security/mfa'), NO_EVENT);
        expect([302, 307]).not.toContain(res.status);
    });
});

/**
 * #3798 — a person PAGE goes to a farm that owes the code.
 *
 * It went to the primary farm, always. With the primary owing nothing, that
 * page cleared the wrong farm (or offered to enrol a code nobody asked for),
 * the session still owed the other farm, and `next` led back here: a loop
 * that never offered the right page.
 */
describe('a person page is sent to the farm that owes the code', () => {
    const location = (res: Response) => new URL(res.headers.get('location') ?? 'http://x/').pathname
        + new URL(res.headers.get('location') ?? 'http://x/').search;

    it('the owing farm, not the primary, keeping where they were going', async () => {
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/account/security'), NO_EVENT);
        expect(res.status).toBe(307);
        expect(location(res)).toBe('/t/globex/auth/mfa?next=%2Faccount%2Fsecurity');
    });

    it('the first owing farm in membership order when several owe', async () => {
        getToken.mockResolvedValue(twoFarmToken({
            memberships: [
                { tenantId: 'tnt_acme', slug: 'acme-corp', role: 'ADMIN' },
                { tenantId: 'tnt_globex', slug: 'globex', role: 'EDITOR' },
                { tenantId: 'tnt_initech', slug: 'initech', role: 'READER' },
            ],
            mfaPendingTenantIds: ['tnt_initech', 'tnt_globex'],
        }));
        const res = await middleware(req('/account/profile'), NO_EVENT);
        expect(location(res)).toBe('/t/globex/auth/mfa?next=%2Faccount%2Fprofile');
    });

    it('the primary when the primary is the one that owes', async () => {
        getToken.mockResolvedValue(twoFarmToken({ mfaPendingTenantIds: ['tnt_acme'] }));
        const res = await middleware(req('/account/security'), NO_EVENT);
        expect(location(res)).toBe('/t/acme-corp/auth/mfa?next=%2Faccount%2Fsecurity');
    });

    it.each([
        ['a TRUNCATED membership list', { membershipsTruncated: true }],
        ['a session minted before the claim existed', { mfaPendingTenantIds: undefined }],
        ['a claimed id no membership maps', { mfaPendingTenantIds: ['tnt_gone'] }],
    ])('falls back to the primary for %s', async (_l, over) => {
        getToken.mockResolvedValue(twoFarmToken(over));
        const res = await middleware(req('/account/security'), NO_EVENT);
        expect(res.status).toBe(307);
        expect(location(res)).toBe('/t/acme-corp/auth/mfa?next=%2Faccount%2Fsecurity');
    });

    it('a farm path still goes to ITS OWN code page', async () => {
        getToken.mockResolvedValue(twoFarmToken());
        const res = await middleware(req('/t/globex/dashboard'), NO_EVENT);
        expect(location(res)).toBe('/t/globex/auth/mfa?next=%2Ft%2Fglobex%2Fdashboard');
    });
});

describe('MFA_REQUIRED names the farm to send the code to (#3792)', () => {
    const bodyOf = async (res: Response) => (await res.json()) as { error?: { code?: string; params?: { tenantSlug?: string } } };

    it('on a PERSON route, the first farm still owed', async () => {
        getToken.mockResolvedValue(twoFarmToken({ mfaOwingSlug: 'globex' }));
        const res = await middleware(req('/api/account/deletion'), NO_EVENT);
        expect(res.status).toBe(403);
        const body = await bodyOf(res);
        expect(body.error?.code).toBe('MFA_REQUIRED');
        expect(body.error?.params).toEqual({ tenantSlug: 'globex' });
    });

    it('on a FARM route, the farm in the path', async () => {
        getToken.mockResolvedValue(twoFarmToken({ mfaOwingSlug: 'globex' }));
        const body = await bodyOf(await middleware(req('/api/t/globex/tasks'), NO_EVENT));
        expect(body.error?.params).toEqual({ tenantSlug: 'globex' });
    });

    it('absent when the cookie cannot name one', async () => {
        getToken.mockResolvedValue(
            twoFarmToken({ membershipsTruncated: true, mfaPendingTenantIds: ['tnt_far'], mfaOwingSlug: null }),
        );
        const res = await middleware(req('/api/account/deletion'), NO_EVENT);
        expect(res.status).toBe(403);
        const body = await bodyOf(res);
        expect(body.error?.code).toBe('MFA_REQUIRED');
        expect(body.error && 'params' in body.error).toBe(false);
    });
});

describe('MFA_REQUIRED never names a farm the caller is not in (#3792)', () => {
    it('a typed slug that is no membership names the owing farm instead', async () => {
        getToken.mockResolvedValue(twoFarmToken({ mfaOwingSlug: 'globex' }));
        const res = await middleware(req('/api/t/someone-elses-farm/tasks'), NO_EVENT);
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error?: { params?: unknown } };
        expect(body.error?.params).toEqual({ tenantSlug: 'globex' });
    });
});
