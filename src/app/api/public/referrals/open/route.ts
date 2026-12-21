/**
 * POST /api/public/referrals/open — the `/r/{code}` landing page's beacon.
 * P10.5 (#1201).
 *
 * Anonymous by design: the person opening a referral link has no account yet.
 * Two effects, both on a code that is live (exists, and its OWNER has
 * `social.referrals`):
 *
 *   · `openCount` +1 — the funnel's «Отворили». Sent by the page's SCRIPT on
 *     mount rather than counted when the page renders, because Viber, like
 *     every chat client, fetches a link-preview of a posted URL, and its
 *     crawler runs no script. Counting renders would count every group member
 *     whose phone drew the preview.
 *   · the `agrent_referral` cookie — HttpOnly, SameSite=Lax, 30 days — which
 *     `POST /api/me/farms` reads when this browser goes on to create a first
 *     farm. A cookie rather than a query parameter threaded through `/start`,
 *     because the wizard leaves the page for an OAuth round-trip and a
 *     parameter does not survive that.
 *
 * ## Uniform answer
 *
 * `204` for a live code, an unknown code, a malformed one and a dead one alike,
 * and the cookie is set for any WELL-FORMED code whether or not it exists, so
 * neither the status nor the headers tell a caller which codes are real.
 * Validity is decided at attribution, where nobody is watching.
 *
 * A request that is not a same-site `application/json` POST (P11.9,
 * `isSameSiteJsonPost`) gets that same 204 and does nothing.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { env } from '@/env';
import { recordReferralOpen } from '@/app-layer/usecases/referrals';
import { withApiErrorHandling } from '@/lib/errors/api';
import { isSameSiteJsonPost } from '@/lib/http/same-site-json';
import {
    normaliseReferralCode,
    REFERRAL_COOKIE,
    REFERRAL_COOKIE_MAX_AGE_SECONDS,
} from '@/lib/referrals/code';
import { ReferralOpenSchema } from '@/lib/schemas';
import { REFERRAL_OPEN_LIMIT } from '@/lib/security/rate-limit';

export const POST = withApiErrorHandling(
    async (req: NextRequest) => {
        const response = new NextResponse(null, { status: 204 });
        // P11.9 — only our own page's JSON beacon counts. A cross-site
        // `text/plain` form is a preflight-free "simple" request; it gets the
        // same bare 204 as an unknown code, so the refusal discloses nothing.
        if (!isSameSiteJsonPost(req)) return response;

        const parsed = ReferralOpenSchema.safeParse(await req.json().catch(() => null));
        const code = parsed.success ? normaliseReferralCode(parsed.data.code) : null;
        if (!code) return response;

        await recordReferralOpen(code);
        response.cookies.set(REFERRAL_COOKIE, code, {
            httpOnly: true,
            sameSite: 'lax',
            secure: env.NODE_ENV === 'production',
            path: '/',
            maxAge: REFERRAL_COOKIE_MAX_AGE_SECONDS,
        });
        return response;
    },
    { rateLimit: { config: REFERRAL_OPEN_LIMIT, scope: 'referral-open' } },
);
