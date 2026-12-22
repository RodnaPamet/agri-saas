/**
 * Is this a cookie-authenticated API write sent from somebody else's page?
 *
 * `SameSite=Lax` keeps the session cookie off a cross-SITE write, but not off
 * one from a neighbouring host under the same registrable domain, which one of
 * the names this app is served on has. The browser sets `Origin` on every
 * write and a page cannot forge it, so the comparison settles it.
 *
 * What it deliberately leaves alone:
 *   - no `Origin` at all: native clients, scripts, server-to-server calls.
 *   - an `Authorization` header: a page cannot attach one to another origin's
 *     request without a preflight, which `cors.ts` refuses.
 *   - no cookie: there is no ambient credential to abuse.
 *
 * `Origin: null` (a sandboxed frame, a page that hides its referrer) IS
 * foreign: none of our own pages sends it.
 */
import type { NextRequest } from 'next/server';
import { isMutationMethod } from './admin-session-guard';
import { isOriginAllowed, type CorsConfig } from './cors';

export function isForeignCookieWrite(req: NextRequest, cors: CorsConfig): boolean {
    const origin = req.headers.get('origin');
    if (!origin || !isMutationMethod(req.method)) return false;
    if (!req.headers.has('cookie') || req.headers.has('authorization')) return false;
    if (isOriginAllowed(origin, cors)) return false;

    // Host against host, not a full origin: the scheme the app sees is the
    // proxy's word, and a wrong one would refuse our own pages. Both names the
    // app is served on pass, because each arrives as its own `Host`.
    let originHost: string;
    try {
        originHost = new URL(origin).host;
    } catch {
        return true;
    }
    const forwarded = req.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
    return originHost !== req.headers.get('host') && originHost !== forwarded;
}
