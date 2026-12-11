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
 * Re-exported, not reimplemented (#3490).
 *
 * The farm screen owned this helper until the org members screen needed the
 * same three states in the same priority order. The rule moved to
 * `@/lib/invites/status-badge`; this module keeps its name and its `Invite`
 * type, so the page and the unit test asserting the priority order are
 * unchanged, and the ORG screen cannot be served by a second copy.
 */
export { inviteStatusBadge } from '@/lib/invites/status-badge';
