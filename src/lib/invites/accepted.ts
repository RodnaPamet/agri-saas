/**
 * Where an accepted invitation goes next.
 *
 * `memberships` is a claim in the session cookie and the Edge reads the cookie,
 * not the database, so a membership gained while signed in is not usable until
 * the cookie is written again. Both `accept-redirect` routes therefore go
 * through `/invite/accepted`, which does that before opening the farm or the
 * organization.
 *
 * The query names WHAT was joined, never a path: the destination is built here,
 * so the page cannot be used to send anybody anywhere else.
 */
export type AcceptedInvite = { farm: string } | { org: string };

const PAGE = '/invite/accepted';
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** The page an accept route redirects to. */
export function acceptedInvitePath(joined: AcceptedInvite): string {
    return `${PAGE}?${new URLSearchParams(joined).toString()}`;
}

/** The path to open afterwards, or `null` when the query names nothing usable. */
export function acceptedInviteDestination(query: { farm?: unknown; org?: unknown }): string | null {
    if (typeof query.farm === 'string' && SLUG.test(query.farm)) return `/t/${query.farm}/dashboard`;
    if (typeof query.org === 'string' && SLUG.test(query.org)) return `/org/${query.org}`;
    return null;
}
