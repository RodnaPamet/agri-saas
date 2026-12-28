/**
 * The browser half of connecting a provider (#3741): the cookie that ties an
 * attempt to one browser, and the way back from the provider.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { answerConnectCallback, type ConnectReturn } from '@/app-layer/usecases/sign-in-methods';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { secureCookiesEnabled } from '@/lib/auth/secure-cookies';
import { logger } from '@/lib/observability/logger';

const MAX_AGE_SECONDS = 10 * 60;
/** Where the web flow returns. */
const SECURITY_PAGE = '/account/security';

/** `__Host-` keeps a sibling subdomain from planting one. */
const cookieName = () => (secureCookiesEnabled() ? '__Host-agrent-connect' : 'agrent-connect');

/**
 * `Lax`: both providers come back by a top-level GET, which carries it, and
 * nothing cross-site otherwise does.
 */
export function setConnectCookie(res: NextResponse, browserSecret: string): void {
    res.cookies.set(cookieName(), browserSecret, {
        httpOnly: true,
        secure: secureCookiesEnabled(),
        sameSite: 'lax',
        path: '/',
        maxAge: MAX_AGE_SECONDS,
    });
}

/**
 * To the page, or to the app. Named `connect_*` so the app cannot take one for
 * the `code` of its own sign-in, which arrives at the same address.
 */
export function connectReturnUrl({ redirectUri, result }: ConnectReturn, provider?: string): string {
    // The account is being deleted (#3881): every session is over, so the page
    // that can still say how it went is the sign-in page.
    if ('appleLink' in result) {
        const login = new URL(`${getAppBaseUrl()}/login`);
        login.searchParams.set('deletion', 'requested');
        login.searchParams.set('erasesAt', result.erasesAt);
        login.searchParams.set('apple', result.appleLink);
        return login.toString();
    }
    const url = new URL(redirectUri ?? `${getAppBaseUrl()}${SECURITY_PAGE}`);
    if ('code' in result) url.searchParams.set('connect_code', result.code);
    else url.searchParams.set('connect_error', result.error);
    if (provider) url.searchParams.set('connect_provider', provider);
    return url.toString();
}

/** The provider sent the browser back with a state of ours. */
export async function handleConnectCallback(req: NextRequest, provider: string, state: string): Promise<NextResponse> {
    const query = req.nextUrl.searchParams;
    let back: ConnectReturn;
    try {
        back = await answerConnectCallback({
            provider,
            state,
            code: query.get('code'),
            providerError: query.get('error'),
            browserSecret: req.cookies.get(cookieName())?.value ?? null,
        });
    } catch (err) {
        // A page the person can read, never a stack in their browser.
        logger.error('sign-in-connect.callback_failed', {
            component: 'sign-in-connect', error: err instanceof Error ? err.message : String(err),
        });
        back = { redirectUri: null, result: { error: 'failed' } };
    }
    const res = NextResponse.redirect(connectReturnUrl(back, provider), 303);
    res.headers.set('Cache-Control', 'no-store');
    // Neither the provider's code nor ours leaves in a Referer.
    res.headers.set('Referrer-Policy', 'no-referrer');
    return res;
}
