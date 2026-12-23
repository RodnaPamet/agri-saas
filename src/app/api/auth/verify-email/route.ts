/**
 * GET  /api/auth/verify-email?token=<raw>   the link in the verification email
 * POST /api/auth/verify-email  { token }    the confirm button it leads to
 *
 * GET only LOOKS at the token and redirects. Mail scanners open links before
 * the person does, and a GET that spent the token left the person with "this
 * link is not valid".
 *
 *   - An account with a password goes to `/reset-password`: that password was
 *     typed before anybody proved the address, so the person who holds the
 *     mailbox chooses their own. Submitting it spends this token.
 *   - An account without one goes to a confirm button on the login page, which
 *     POSTs here.
 *   - Anything else goes to the login page with a status flag.
 *
 * Opening the link therefore activates nothing, and each token still works
 * once. The flag tells "invalid" from "expired", which is not an enumeration
 * vector: 256-bit tokens are unguessable.
 */

import { NextResponse, type NextRequest } from 'next/server';

import { jsonResponse } from '@/lib/api-response';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { consumeEmailVerification, readEmailVerification } from '@/lib/auth/email-verification';
import { withApiErrorHandling } from '@/lib/errors/api';
import { VerifyEmailSchema } from '@/lib/schemas';
import { LOGIN_LIMIT } from '@/lib/security/rate-limit';
import { withValidatedBody } from '@/lib/validation/route';

function redirectTo(path: string): NextResponse {
    // NextResponse.redirect REQUIRES an absolute URL — it throws on a
    // relative one, which surfaces as a 500 on every click of a verification
    // link. APP_URL is optional in env, so `env.APP_URL ?? ''` used to do
    // exactly that whenever APP_URL was unset.
    const res = NextResponse.redirect(`${getAppBaseUrl()}${path}`, { status: 302 });
    // The Location carries a token that still works.
    res.headers.set('Cache-Control', 'no-store');
    res.headers.set('Referrer-Policy', 'no-referrer');
    return res;
}

export async function GET(req: NextRequest): Promise<NextResponse> {
    const token = req.nextUrl.searchParams.get('token') ?? '';
    const link = await readEmailVerification(token);
    if (!link.ok) return redirectTo(`/login?verifyStatus=${link.reason}`);

    switch (link.next) {
        case 'choose_password':
            return redirectTo(`/reset-password?token=${encodeURIComponent(token)}`);
        case 'confirm':
            return redirectTo(`/login?verifyStatus=confirm&verifyToken=${encodeURIComponent(token)}`);
        case 'done':
            return redirectTo('/login?verifyStatus=verified');
    }
}

export const POST = withApiErrorHandling(
    withValidatedBody(VerifyEmailSchema, async (_req, _ctx, body) => {
        const result = await consumeEmailVerification(body.token);
        return jsonResponse({ status: result.ok ? 'verified' : result.reason });
    }),
    // Its own preset, so slow mode never narrows the way out of slow mode.
    { rateLimit: { config: LOGIN_LIMIT, scope: 'verify-email-confirm' } },
);
