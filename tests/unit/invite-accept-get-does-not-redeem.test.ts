/**
 * #3347 / #3348 — accepting an invite is a POST, and a refusal is a CODE.
 *
 * ## What GET used to do
 *
 * Both `accept-redirect` routes redeemed on GET. The org one exported GET and
 * POST over one handler; the tenant one was GET-ONLY, and its GET was the LIVE
 * path — the invite page linked to it and `/login?callbackUrl=` returned there
 * after sign-in. Measured on production before the change: 12 tenant invites
 * with 7 accepted, against zero org invites and zero org memberships, so the
 * redemptions that actually happen went through a safe method.
 *
 * Redemption needs the invitee's own session cookie, so no unfurl bot, link
 * scanner or third party could ever trigger it — that is what kept this
 * hygiene rather than a vulnerability. What remained was the signed-in
 * machine: a browser prefetching or prerendering the URL sends cookies, so the
 * token burned with nobody clicking, and the person then met the invite page's
 * error state for an invite they had just successfully accepted.
 *
 * ## What this asserts, and why it executes
 *
 * That GET calls NOTHING — not that it answers a particular status. A 303 is
 * available either way, and the defect was that a 303 arrived having already
 * written a membership. So the assertion is on the usecase never being
 * reached, which only running the handler can show.
 *
 * The code set is asserted through the handler too, because the mapping from a
 * thrown error to a query parameter lives in the route rather than in any
 * schema.
 */
import { NextRequest } from 'next/server';

const redeemInvite = jest.fn();
jest.mock('@/app-layer/usecases/tenant-invites', () => ({
    redeemInvite: (...a: unknown[]) => redeemInvite(...a),
}));

const redeemOrgInvite = jest.fn();
jest.mock('@/app-layer/usecases/org-invites', () => ({
    redeemOrgInvite: (...a: unknown[]) => redeemOrgInvite(...a),
}));

const authWithSuspension = jest.fn();
jest.mock('@/lib/auth/session-gate', () => ({
    authWithSuspension: () => authWithSuspension(),
}));

jest.mock('@/lib/auth/suspended-refusal-audit', () => ({
    recordSuspendedRefusal: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/lib/security/rate-limit-middleware', () => ({
    enforceRateLimit: jest.fn().mockResolvedValue({ response: null }),
    getClientIp: () => '203.0.113.1',
    isRateLimitBypassed: () => true,
}));

const TOKEN = 'tok_3347';
const params = { params: Promise.resolve({ token: TOKEN }) };

function req(method: 'GET' | 'POST', path: string): NextRequest {
    return new NextRequest(`http://localhost${path}`, { method });
}

beforeEach(() => {
    jest.clearAllMocks();
    authWithSuspension.mockResolvedValue({
        session: { user: { id: 'u_1', email: 'invitee@example.test' } },
        suspended: false,
    });
});

describe('GET does not redeem — #3347', () => {
    it('the TENANT route: GET calls the usecase ZERO times and sends you to the page', async () => {
        const mod = await import('@/app/api/invites/[token]/accept-redirect/route');

        const res = await mod.GET(req('GET', `/api/invites/${TOKEN}/accept-redirect`), params);

        // The property. A 303 was always available; what changed is that it
        // no longer arrives after a membership has been written.
        expect(redeemInvite).not.toHaveBeenCalled();
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toContain(`/invite/${TOKEN}`);
        // NOT 307: a 307 preserves the method, which for a prefetched GET is
        // the navigation being redirected away from.
        expect(res.status).not.toBe(307);
    });

    it('the ORG route: same', async () => {
        const mod = await import('@/app/api/org/invite/[token]/accept-redirect/route');

        const res = await mod.GET(
            req('GET', `/api/org/invite/${TOKEN}/accept-redirect`), params);

        expect(redeemOrgInvite).not.toHaveBeenCalled();
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toContain(`/invite/org/${TOKEN}`);
    });

    it('POST still redeems on BOTH — the control', async () => {
        // Without this the suite is satisfied by two routes that do nothing at
        // all, which is the same reading as a working fix.
        redeemInvite.mockResolvedValue({ slug: 'farm' });
        redeemOrgInvite.mockResolvedValue({ organizationSlug: 'org' });

        const tenant = await import('@/app/api/invites/[token]/accept-redirect/route');
        const tRes = await tenant.POST(
            req('POST', `/api/invites/${TOKEN}/accept-redirect`), params);
        expect(redeemInvite).toHaveBeenCalledTimes(1);
        expect(tRes.status).toBe(303);
        // The session is refreshed there before the farm is opened.
        expect(tRes.headers.get('location')).toContain('/invite/accepted?farm=farm');

        const org = await import('@/app/api/org/invite/[token]/accept-redirect/route');
        const oRes = await org.POST(
            req('POST', `/api/org/invite/${TOKEN}/accept-redirect`), params);
        expect(redeemOrgInvite).toHaveBeenCalledTimes(1);
        expect(oRes.status).toBe(303);
        expect(oRes.headers.get('location')).toContain('/invite/accepted?org=org');
    });
});

describe('a refusal travels as a CODE — #3348', () => {
    it.each([
        ['INVITE_EXPIRED', 'INVITE_EXPIRED'],
        ['INVITE_REVOKED', 'INVITE_REVOKED'],
        ['INVITE_ALREADY_ACCEPTED', 'INVITE_ALREADY_ACCEPTED'],
        ['INVITE_EMAIL_MISMATCH', 'INVITE_EMAIL_MISMATCH'],
    ])('%s reaches the page as itself', async (code, expected) => {
        redeemInvite.mockRejectedValue(
            Object.assign(new Error('developer prose nobody should read'), {
                status: 410, code,
            }),
        );
        const mod = await import('@/app/api/invites/[token]/accept-redirect/route');

        const res = await mod.POST(
            req('POST', `/api/invites/${TOKEN}/accept-redirect`), params);

        const loc = res.headers.get('location') ?? '';
        expect(new URL(loc, 'http://localhost').searchParams.get('error')).toBe(expected);
        // The prose must NOT ride along — that is the whole subject.
        expect(loc).not.toContain('developer');
    });

    it('an UNPUBLISHED code collapses to the catch-all, bounding the parameter', async () => {
        // The closed set is what keeps arbitrary text out of a URL, browser
        // history and an access log. A code the route does not publish is a
        // deployment skew, not something to forward.
        redeemInvite.mockRejectedValue(
            Object.assign(new Error('x'), { status: 500, code: 'SOMETHING_ELSE' }),
        );
        const mod = await import('@/app/api/invites/[token]/accept-redirect/route');

        const res = await mod.POST(
            req('POST', `/api/invites/${TOKEN}/accept-redirect`), params);

        expect(new URL(res.headers.get('location') ?? '', 'http://localhost')
            .searchParams.get('error')).toBe('INVITE_REDEMPTION_FAILED');
    });

    it('and a plain Error carries no message into the URL either', async () => {
        redeemInvite.mockRejectedValue(new Error('Could not accept invite. Please try again.'));
        const mod = await import('@/app/api/invites/[token]/accept-redirect/route');

        const res = await mod.POST(
            req('POST', `/api/invites/${TOKEN}/accept-redirect`), params);

        const loc = res.headers.get('location') ?? '';
        expect(new URL(loc, 'http://localhost').searchParams.get('error'))
            .toBe('INVITE_REDEMPTION_FAILED');
        expect(loc).not.toContain('Please try again');
    });
});
