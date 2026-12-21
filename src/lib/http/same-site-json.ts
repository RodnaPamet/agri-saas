import type { NextRequest } from 'next/server';

/**
 * Is this an anonymous JSON POST a browser could only have sent from our own
 * pages? P11.9.
 *
 * An anonymous route that reads `req.json()` whatever the `Content-Type` can
 * be driven by any other site: a plain HTML `<form enctype="text/plain">` (or
 * a `fetch` with a CORS-safelisted type) is a "simple" request, so the browser
 * sends it cross-site with no preflight and with this site's `SameSite=Lax`
 * cookies withheld only on subresource requests. Requiring
 * `application/json` forces a preflight that this API never answers, and
 * `Sec-Fetch-Site: cross-site` lets a modern browser say outright where the
 * request came from.
 *
 * `Sec-Fetch-Site` ABSENT is allowed: older browsers and non-browser clients
 * do not send it, and the content-type requirement still holds for them.
 * `same-site` is allowed too — `app.agrent.bg` and a subdomain are one site.
 *
 * The caller decides the ANSWER. The referral routes keep their uniform
 * responses, so a refused request looks exactly like any other bad one.
 */
export function isSameSiteJsonPost(req: NextRequest): boolean {
    const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (type !== 'application/json') return false;
    if ((req.headers.get('sec-fetch-site') ?? '').toLowerCase() === 'cross-site') return false;
    return true;
}
