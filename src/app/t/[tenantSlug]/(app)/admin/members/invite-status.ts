/**
 * The invite row's status, and the type it reads — #3464.
 *
 * ## Why this is its own module
 *
 * It began as two exports on `page.tsx`, and
 * `tests/guards/app-router-module-exports.test.ts` refused them: Next's App
 * Router permits a fixed set of exports from a route module and rejects the
 * rest with TS2344 — but only AFTER a build, so CI's Typecheck job cannot see
 * it and the failure would have arrived as a broken Build. The guard names the
 * remedy it wants, which is this file.
 *
 * Exported at all because the deliverable is the PRIORITY ORDER between three
 * exclusive states, and there is no rendered test for this page (a client
 * component behind three fetches) that could reach more than one branch per
 * mount. Same trade P8.3 made for `buildTimelineRows`.
 */

export interface Invite {
    id: string;
    email: string;
    role: string;
    expiresAt: string;
    createdAt: string;
    invitedBy: { id: string; name: string | null } | null;
    /**
     * Derived server-side (#3464): `'PENDING'` or `'REFUSED'`. Not inferred
     * here from `refusedAt` — two clients read this list and an inference
     * duplicated in both is how they come to disagree about what a row means.
     */
    status?: 'PENDING' | 'REFUSED';
    refusedAt?: string | null;
    refusedReason?: string | null;
    /**
     * #1769's delivery token (`'BOUNCED'`, `'COMPLAINED'`, `'UNKNOWN'`, or
     * null for "nothing has come back"). It has been served since then and
     * rendered NOWHERE on the web — the field was added for the iOS client
     * and this page never grew a cell for it, so the screen's own question,
     * "has my invite actually gone out?", stayed unanswered here. The status
     * column below reads it.
     */
    inviteDelivery?: string | null;
}

/**
 * The invite row's single status badge — #3464.
 *
 * Three EXCLUSIVE states, in priority order, and the order is the design:
 *
 *   1. REFUSED — terminal. Somebody opened the link signed in as somebody
 *      else, which BURNT the invite (`redeemInvite` claims it before it checks
 *      the address). Nothing else about the row matters once this is true.
 *   2. A delivery failure — #1769 has served `inviteDelivery` since then and
 *      this screen rendered it NOWHERE, so "has my invite actually gone out?"
 *      went unanswered on the web while the iOS client could answer it.
 *   3. Pending.
 *
 * An unrecognised delivery token maps to the generic problem label rather than
 * to "pending", which is the rule that field's own docblock states: an unknown
 * provider event rendering as "still pending" is the exact bug it exists to
 * fix.
 *
 * EXPORTED for its test, the way P8.3 exports `buildTimelineRows` — "so the
 * grouping and divider rules, the actual deliverable, are asserted on the row
 * shape rather than inferred from the DOM". There is no rendered test for this
 * page (it is a client component behind three fetches), and the deliverable
 * here is the priority order, which a DOM assertion would only reach one
 * branch of at a time.
 */
export function inviteStatusBadge(inv: Invite): {
    variant: 'error' | 'warning' | 'neutral';
    key: string;
} {
    if (inv.status === 'REFUSED') {
        return {
            variant: 'error',
            key: inv.refusedReason === 'EMAIL_MISMATCH'
                ? 'inviteRefusedEmailMismatch'
                : 'inviteRefused',
        };
    }
    if (inv.inviteDelivery) {
        return {
            variant: 'warning',
            key: inv.inviteDelivery === 'BOUNCED'
                ? 'inviteBounced'
                : inv.inviteDelivery === 'COMPLAINED'
                    ? 'inviteComplained'
                    : 'inviteDeliveryUnknown',
        };
    }
    return { variant: 'neutral', key: 'invitePending' };
}
