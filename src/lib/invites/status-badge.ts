/**
 * An invite row's single status badge, for BOTH invite kinds — #3464 (farm),
 * #3490 (organization).
 *
 * ## Three EXCLUSIVE states, in priority order, and the order is the design
 *
 *   1. REFUSED — terminal. Somebody opened the link signed in as somebody
 *      else, which BURNT the invite (both redeemers claim it before they check
 *      the address). Nothing else about the row matters once this is true.
 *   2. A delivery failure — #1769 has served a delivery token since then and
 *      neither members screen rendered it, so "has my invite actually gone
 *      out?" went unanswered on the web while the iOS client could answer it.
 *   3. Pending.
 *
 * Both states 1 and 2 can be true at once: the email bounced AND somebody then
 * opened the link with the wrong account. The remedies differ — "send a new
 * invite" against "wait, or check the address" — and only REFUSED is terminal,
 * so it wins.
 *
 * An unrecognised delivery token maps to the generic problem label rather than
 * to "pending", which is the rule that field's own docblock states: an unknown
 * provider event rendering as "still pending" is the exact bug it exists to
 * fix.
 *
 * ## Why ONE function and not one per screen
 *
 * The farm screen shipped this in #3491 and the org screen needed the same
 * three states a day later. The priority order is the deliverable, not the
 * markup, and a second spelling is how one of them comes to be relaxed —
 * #1664 is this repo's instance of that shape. The two screens still differ in
 * what they pass in and in which catalogue namespace renders the key
 * (`admin.members` against `org.members`), which is why this returns a KEY
 * rather than a sentence.
 *
 * EXPORTED for its test, the way P8.3 exports `buildTimelineRows` — "so the
 * grouping and divider rules, the actual deliverable, are asserted on the row
 * shape rather than inferred from the DOM". Neither screen has a rendered test
 * that could reach more than one branch per mount: both are client components
 * behind several fetches.
 */
export interface InviteStatusFields {
    /**
     * Derived SERVER-side: `'PENDING'` or `'REFUSED'`. Never inferred at a
     * call site from `refusedAt` — two clients read each of these lists and an
     * inference duplicated in both is how they come to disagree about what a
     * row means.
     */
    status?: 'PENDING' | 'REFUSED';
    refusedReason?: string | null;
    /**
     * #1769's delivery token (`'BOUNCED'`, `'COMPLAINED'`, `'UNKNOWN'`, or
     * null for "nothing has come back"), as `inviteDeliveryToken` produces it.
     * Never the raw provider event type: mapping it here would be the second
     * spelling that module exists to prevent.
     */
    inviteDelivery?: string | null;
}

export function inviteStatusBadge(inv: InviteStatusFields): {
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
