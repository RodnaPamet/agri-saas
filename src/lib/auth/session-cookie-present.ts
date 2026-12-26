/**
 * Does this request carry a session cookie at all? By NAME only: no decode, no
 * database read.
 *
 * For a surface that only needs to know whether to OFFER something to a
 * signed-in person (the 404 page's sign-out), where a full session pass would
 * be a cost on every page that renders it. Never an authorisation decision:
 * the cookie may be expired or revoked, and a stale one only shows a button.
 *
 * Every name NextAuth may use: the v4 and v5 names, with or without the
 * `__Secure-` / `__Host-` prefix, and chunked (`.0`, `.1`, …) when the token
 * outgrows one cookie.
 */
const SESSION_COOKIE = /^(?:__Secure-|__Host-)?(?:next-auth|authjs)\.session-token(?:\.\d+)?$/;

export function hasSessionCookie(names: Iterable<string>): boolean {
    for (const name of names) if (SESSION_COOKIE.test(name)) return true;
    return false;
}
