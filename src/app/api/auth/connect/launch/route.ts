/**
 * `GET /api/auth/connect/launch?ticket=…` — the phone's browser opens this to
 * add Google to an account (#3741).
 *
 * That browser has no Agrent session, so the ticket the signed-in app was given
 * is the credential: random, ten minutes, and good for one opening. It grants
 * nothing by itself. It sends the browser to Google, and the answer is worth
 * something only to the app session that asked.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { launchConnect } from '@/app-layer/usecases/sign-in-methods';
import { connectReturnUrl, setConnectCookie } from '@/lib/auth/connect/browser';
import { withApiErrorHandling } from '@/lib/errors/api';

export const runtime = 'nodejs';

export const GET = withApiErrorHandling(
    async (req: NextRequest) => {
        const launched = await launchConnect(req.nextUrl.searchParams.get('ticket') ?? '');
        const res = NextResponse.redirect(
            launched?.authorizeUrl ?? connectReturnUrl({ redirectUri: null, result: { error: 'expired' } }),
            303,
        );
        if (launched) setConnectCookie(res, launched.browserSecret);
        res.headers.set('Cache-Control', 'no-store');
        res.headers.set('Referrer-Policy', 'no-referrer');
        return res;
    },
    // Limited at the Edge, in `classifyEndpoint`'s high tier: the wrapper does
    // not limit a GET.
    { rateLimit: false },
);
