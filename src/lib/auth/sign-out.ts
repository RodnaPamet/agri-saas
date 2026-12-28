'use client';

/**
 * The single client sign-out path.
 *
 * ## Why a wrapper rather than five edits
 *
 * The CLIENT `signOut()` from `next-auth/react` was called from three
 * places — the user menu, the app shell, the command palette. Purging on
 * sign-out means every one of them has to do it, and a fourth added later
 * has to remember. That is the shape of a rule nobody keeps, so the rule
 * is a function instead, and `tests/guards/sign-out-purges.test.ts` bans
 * the raw client call outside this module.
 *
 * ## Every way a session ends on this device
 *
 * `/tenants`, `/no-tenant` and `/suspended` are server components; they mount
 * `<SignOutButton>`, which calls this. The screens that end the session by
 * REVOKING it (this device, a password change or reset, "sign out my
 * sessions") navigate rather than call `signOut`, so they await
 * `purgeDeviceCaches` first. Until 2026-12-22 all of them left the caches
 * behind, and `public/sw.js` serves those by URL with no session check.
 *
 * ## What it purges, and what it deliberately does not
 *
 * `sweepClientStores({ maxAgeMs: 0 })` — the same sweep that runs on a
 * timer, at its strongest setting. It clears CACHES: field snapshots,
 * the persistent SWR buckets, and the tenant Cache Storage buckets.
 *
 * It also drops this browser's push subscription, but only once the session is
 * known to be over. A sign-out that fails (no signal) leaves the person signed
 * in, and their alerts must not have gone quietly in the meantime. The next
 * person, or the same one, switches them on again for themselves.
 *
 * It does **not** touch the outbox, and that is the whole reason this is
 * safe to run at sign-out at all. Queued field work exists nowhere else;
 * deleting it would be unrecoverable, it would race the flush loop, and
 * clearing the manifest alongside the queue is exactly the shape the loss
 * detector reads as "this phone deleted your work". Since the queue is
 * bound to the operator who queued it, another operator signing in cannot
 * send it either — it is held, visibly, until its owner returns.
 *
 * ## Messages waiting for a signal go too, once the session is over
 *
 * They are only in this page's memory and belong to the person leaving
 * (#4079). Dropped after the sign-out answered and before the navigation, so a
 * sign-out that fails with no signal, which is when they exist, does not cost
 * them; and so the browser does not ask about words nobody can send any more.
 *
 * So the honest summary of what sign-out now does: everything this device
 * cached is gone; everything it still owes the server is kept.
 *
 * ## Ordering and failure
 *
 * The purge runs BEFORE `signOut`, so a sign-out that never completes
 * (offline, and this app is used offline by design) still leaves the
 * device clean — which is the point of purging at all. The cost of that
 * ordering is one refetch if the sign-out then fails and the operator
 * stays, which is the correct thing to trade.
 *
 * The purge is raced against a short budget so a wedged Cache Storage
 * cannot strand someone on a screen they are trying to leave. Sign-out
 * proceeds regardless; a stuck purge must never become a stuck sign-out.
 */
import { signOut } from 'next-auth/react';
import { dropWaitingMessages } from '@/lib/messaging/waiting-messages';
import { sweepClientStores } from '@/lib/offline/client-data-retention';
import { resetAppBadge } from '@/lib/pwa/app-badge';
import { unsubscribeWebPush } from '@/lib/pwa/web-push-device';

/** Longest the purge may delay the sign-out it precedes. */
export const PURGE_BUDGET_MS = 2_000;

export interface SignOutOptions {
    callbackUrl?: string;
}

/**
 * The purge half, for a screen whose session was revoked by an API call and
 * which then navigates. Bounded and non-throwing, so it can be awaited in
 * front of the navigation.
 */
export async function purgeDeviceCaches(): Promise<void> {
    dropWaitingMessages();
    await Promise.all([withinBudget(unsubscribeWebPush()), purgeCaches()]);
}

async function purgeCaches(): Promise<void> {
    // P11.5 — the icon badge counts THIS person's unread items, so it goes
    // with them. Synchronous and non-throwing; a phone left signed out must
    // not keep advertising a number from the session that just ended.
    resetAppBadge();
    await withinBudget(sweepClientStores({ maxAgeMs: 0 }));
}

/** Settles when `work` does, or at the budget. Never throws. */
async function withinBudget(work: Promise<unknown>): Promise<void> {
    try {
        await Promise.race([work, new Promise((resolve) => setTimeout(resolve, PURGE_BUDGET_MS))]);
    } catch {
        // A wedged browser API might throw. It must not block the sign-out.
    }
}

/**
 * Did next-auth end the session? It answers a missing or stale CSRF token with
 * 200 and the address of its own confirmation page (`…/signout?csrf=true`),
 * having signed nobody out.
 */
function signedOut(url: string | undefined): boolean {
    return !!url && !/\/signout\?(?:.*&)?csrf=true/.test(url);
}

export async function signOutAndPurge(options: SignOutOptions = {}): Promise<void> {
    const { callbackUrl = '/login' } = options;
    await purgeCaches();
    // Not redirected by next-auth, so the subscription can be dropped between
    // the answer and the navigation. Offline this throws and nothing changes.
    const done = await signOut({ callbackUrl, redirect: false });
    if (signedOut(done?.url)) await withinBudget(unsubscribeWebPush());
    dropWaitingMessages();
    window.location.href = done?.url ?? callbackUrl;
}
