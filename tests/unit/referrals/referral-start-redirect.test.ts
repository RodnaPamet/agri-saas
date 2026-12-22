/**
 * GET /r/{code}/start — the referral page's main button (2026-12-21).
 *
 * Carries the code in the LINK, so the inviter keeps the credit when the
 * page's beacon script has not run before the tap. Executed: the handler is
 * called and its response read, cookie flags included, because a cookie with
 * the wrong flags is a cookie `POST /api/me/farms` may never see.
 */
const recordReferralOpen = jest.fn();
jest.mock('@/app-layer/usecases/referrals', () => ({
    recordReferralOpen: (...a: unknown[]) => recordReferralOpen(...a),
}));

import { NextRequest } from 'next/server';

import { GET } from '@/app/r/[code]/start/route';
import { REFERRAL_COOKIE, REFERRAL_COOKIE_MAX_AGE_SECONDS, generateReferralCode } from '@/lib/referrals/code';

async function hit(code: string) {
    const req = new NextRequest(`http://localhost/r/${encodeURIComponent(code)}/start`);
    return GET(req, { params: Promise.resolve({ code }) });
}

beforeEach(() => recordReferralOpen.mockReset());

describe('GET /r/{code}/start', () => {
    it('sets the attribution cookie and sends the browser to /start', async () => {
        const code = generateReferralCode();
        const res = await hit(code);

        expect(res.status).toBe(303);
        // Relative on purpose: never depends on the proxied host name.
        expect(res.headers.get('location')).toBe('/start');
        const cookie = res.cookies.get(REFERRAL_COOKIE);
        expect(cookie?.value).toBe(code);
        expect(cookie).toMatchObject({
            httpOnly: true,
            sameSite: 'lax',
            path: '/',
            maxAge: REFERRAL_COOKIE_MAX_AGE_SECONDS,
        });
    });

    it('normalises the code the same way the beacon does', async () => {
        const code = generateReferralCode();
        const res = await hit(code.toUpperCase());
        expect(res.cookies.get(REFERRAL_COOKIE)?.value).toBe(code);
    });

    it('does NOT count an open — the beacon alone counts «Отворили»', async () => {
        await hit(generateReferralCode());
        expect(recordReferralOpen).not.toHaveBeenCalled();
    });

    it('a malformed code still reaches /start, with no cookie', async () => {
        const res = await hit('../../etc');
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toBe('/start');
        expect(res.cookies.get(REFERRAL_COOKIE)).toBeUndefined();
    });
});
