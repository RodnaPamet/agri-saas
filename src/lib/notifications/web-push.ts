/**
 * Web Push delivery — the browser-push channel for the notification system.
 * Server-only by construction (imports the `web-push` Node lib + the
 * tenant-scoped DB context helper);
 * never import it from a client component.
 *
 * Opt-in + permission-graceful at every layer:
 *   - Unconfigured (no VAPID keys) → {@link isWebPushConfigured} is false and
 *     every send is a silent no-op, so dev/CI/self-hosted run without push.
 *   - Per recipient: a user with no subscriptions is skipped.
 *   - Dead endpoints (404/410 from the push service) are pruned so they
 *     don't accumulate. A BLOCKED endpoint is never pruned — see the gate
 *     below: the block is OUR policy, not the push service saying the browser
 *     is gone, and `public/sw.js` has no `pushsubscriptionchange` handler, so
 *     a deleted row comes back only if the person switches alerts on again.
 *   - A browser whose session has ended is skipped (`ended-sessions.ts`).
 *
 * Never holds a DB transaction open across the network send: the
 * subscriptions are read in a short tenant-scoped tx, the actual sends fan
 * out OUTSIDE any tx, and pruning is a second short tx. Always awaited by
 * the caller so the push fires within the originating request/job.
 */
// web-push 4 is ESM-only, with NAMED exports and no default (4.0.0, "migrate
// package to ESM"), so the v3 default import would bind to nothing. The
// namespace import keeps every call site below exactly as it was.
import * as webpush from 'web-push';
import { runInTenantContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { logger } from '@/lib/observability/logger';
import { TransportOutcome, noSend } from './transport-outcome';
import { withoutEndedSessions } from './ended-sessions';
import { checkPushEndpoint, assertPublicAddress } from '@/lib/security/webhook-safety';
import { BlockedRequestError, fetchPublicUrl } from '@/lib/security/safe-fetch';
import { env } from '@/env';
import type { RequestContext } from '@/app-layer/types';

/**
 * The whole send, headers and all. A deadline rather than a socket idle
 * timeout: a peer that keeps the socket busy resets an idle timer for ever and
 * would hold this queue slot with it.
 */
const SEND_DEADLINE_MS = 10_000;

let configured: boolean | null = null;

/** True once VAPID keys are present + applied. Cached after first check. */
export function isWebPushConfigured(): boolean {
    if (configured !== null) return configured;
    const pub = env.VAPID_PUBLIC_KEY;
    const priv = env.VAPID_PRIVATE_KEY;
    if (pub && priv) {
        webpush.setVapidDetails(env.VAPID_SUBJECT || 'mailto:ops@agrent.bg', pub, priv);
        configured = true;
    } else {
        configured = false;
    }
    return configured;
}

export interface WebPushPayload {
    title: string;
    body: string;
    /** Deep-link opened on notification click. */
    url?: string;
    /** Coalescing tag — a newer push with the same tag replaces the old. */
    tag?: string;
}

/**
 * Send a Web Push to every device the recipient has subscribed in this
 * tenant. `ctx` provides the tenant scope for the (RLS-bound) subscription
 * read/prune; `recipientUserId` is who receives it. Fully best-effort.
 */
export async function sendWebPushToUser(
    ctx: RequestContext,
    recipientUserId: string,
    payload: WebPushPayload,
): Promise<TransportOutcome> {
    if (!isWebPushConfigured()) return noSend();

    let subs: Array<{ id: string; endpoint: string; p256dh: string; auth: string }> = [];
    try {
        /**
         * `platform: 'WEB'` is load-bearing, not tidiness (#1764).
         *
         * The table now holds APNs rows too, and they have no `endpoint` — so
         * without this filter they would be fetched, fail the SSRF gate below
         * on a null endpoint, and be counted as dead devices by the prune at
         * the end. Filtering in SQL rather than after the read means an iOS
         * row never enters this function's world at all.
         *
         * The per-row dispatch that picks a transport belongs one level up;
         * this function's whole contract is Web Push, and it says so.
         */
        const stored = await runInTenantContext(ctx, (db) =>
            db.pushSubscription.findMany({
                where: { tenantId: ctx.tenantId, userId: recipientUserId, platform: 'WEB' },
                select: { id: true, endpoint: true, p256dh: true, auth: true, userSessionId: true },
                take: 25,
            }),
        );
        const rows = await withoutEndedSessions(recipientUserId, 'WEB', stored);
        /**
         * The three columns are nullable in the schema and non-null for a WEB
         * row by `PushSubscription_web_shape`. This filter is what makes
         * TypeScript agree — and it is a DEFENCE rather than a cast: a row
         * that somehow carried a null here (a constraint dropped by a future
         * migration, a direct database write) is skipped instead of crashing
         * a notification send for every other device the person owns.
         */
        subs = rows.flatMap((r) =>
            r.endpoint !== null && r.p256dh !== null && r.auth !== null
                ? [{ id: r.id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth }]
                : [],
        );
    } catch {
        // Retryable, and counted as ONE: no device was addressed, so there is
        // no device count to report. Returning a bare `undefined` here is what
        // made a failed read indistinguishable from a successful send at the
        // caller (#2171).
        return { sent: 0, retryable: 1 };
    }
    if (subs.length === 0) return noSend();

    return deliverToSubscriptions(subs, payload, {
        tenantId: ctx.tenantId,
        prune: (dead) =>
            runInTenantContext(ctx, (db) =>
                db.pushSubscription.deleteMany({ where: { id: { in: dead } } }),
            ).then(() => undefined),
    });
}

/** One Web Push subscription, reduced to what a send needs. */
interface WebSub {
    id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
}

/**
 * Send to every browser ONE PERSON has registered, in every farm — #2987.
 *
 * The sibling of `sendApnsToPerson`, and the reasoning is identical: a channel
 * post and a direct message carry no `tenantId`, `PushSubscription` is one row
 * per (tenant, user, endpoint), and a resolved-tenant read would miss a device
 * registered under a different farm. See that function's docblock and the
 * `person-push-devices` entry in `rls-middleware.ts`.
 *
 * ## The dedupe key is the ENDPOINT, not the device token
 *
 * A browser's identity here is its push endpoint — the capability URL the push
 * service issued — so two rows for one browser in two farms share it. Keyed on
 * `id` the dedupe would collapse nothing, because `id` is exactly what differs.
 */
export async function sendWebPushToPerson(
    recipientUserId: string,
    payload: WebPushPayload,
): Promise<TransportOutcome> {
    if (!isWebPushConfigured()) return noSend();

    let subs: WebSub[] = [];
    try {
        const stored = await runWithoutRls({ reason: 'person-push-devices' }, (db) =>
            db.pushSubscription.findMany({
                where: { userId: recipientUserId, platform: 'WEB' },
                select: { id: true, endpoint: true, p256dh: true, auth: true, userSessionId: true },
                // Rows are farms times browsers, counted before the dedupe
                // below, so a small bound could drop a whole browser.
                take: 200,
            }),
        );
        const rows = await withoutEndedSessions(recipientUserId, 'WEB', stored);
        const seen = new Set<string>();
        subs = rows.flatMap((r) => {
            if (r.endpoint === null || r.p256dh === null || r.auth === null) return [];
            if (seen.has(r.endpoint)) return [];
            seen.add(r.endpoint);
            return [{ id: r.id, endpoint: r.endpoint, p256dh: r.p256dh, auth: r.auth }];
        });
    } catch {
        return { sent: 0, retryable: 1 };
    }
    if (subs.length === 0) return noSend();

    // Pruned privileged for `pruneDeadTokensForPerson`'s reason: a subscription
    // the push service reported gone may sit under a farm this person has left,
    // and a tenant-scoped delete would remove ZERO rows and return normally.
    return deliverToSubscriptions(subs, payload, {
        tenantId: 'person',
        prune: (dead) =>
            runWithoutRls({ reason: 'person-push-devices' }, (db) =>
                db.pushSubscription.deleteMany({ where: { id: { in: dead } } }),
            ).then(() => undefined),
    });
}

/**
 * The gate-and-send half, shared by both entry points.
 *
 * Extracted rather than copied, because the copy that matters is the SSRF
 * GATE: `web-push` validates nothing about where an endpoint points, so a
 * second entry point that read endpoints and skipped this would be a working
 * SSRF against the one seam built to stop it. `tenantId` is for the LOG only —
 * the person path passes the sentinel, because a channel post has no farm.
 */
async function deliverToSubscriptions(
    subs: readonly WebSub[],
    payload: WebPushPayload,
    opts: { tenantId: string; prune: (dead: string[]) => Promise<void> },
): Promise<TransportOutcome> {
    const ctx = { tenantId: opts.tenantId } as const;

    // ── SSRF gate, at the only seam that sees a STORED endpoint (#696) ──
    //
    // `endpoint` is client-supplied and `web-push` validates nothing about it.
    //
    // The schema rejects a bad host at write time, but that cannot help a row
    // stored under an older policy, and a DNS answer can change after the row
    // was written. So both halves run here: the structural check, then the
    // resolve-and-recheck.
    const gated = await Promise.all(
        subs.map(async (s) => {
            const structural = checkPushEndpoint(s.endpoint);
            if (!structural.ok) return { sub: s, block: structural };
            const resolved = await assertPublicAddress(structural.host!);
            return { sub: s, block: resolved.ok ? null : resolved };
        }),
    );
    for (const g of gated) {
        if (!g.block) continue;
        // A DISTINCT event, never `web-push.send_failed`. That line's only
        // discriminator is `status`, and a block would arrive as `status: 0` —
        // indistinguishable from a network blip. Host and reason only; the
        // endpoint path is a capability URL.
        logger.warn('web-push.endpoint_blocked', {
            component: 'web-push',
            tenantId: ctx.tenantId,
            host: g.block.host ?? 'unknown',
            reason: g.block.reason ?? 'blocked',
        });
    }
    const sendable = gated.filter((g) => !g.block).map((g) => g.sub);
    // Every endpoint blocked. NOT retryable: the SSRF gate's verdict is a
    // property of the stored row, and asking it twice gets the same answer.
    if (sendable.length === 0) return noSend();

    const body = JSON.stringify(payload);
    const dead: string[] = [];
    let sent = 0;
    let retryable = 0;
    await Promise.all(
        sendable.map(async (s) => {
            try {
                const status = await postToPushService(s, body);
                if (status >= 200 && status < 300) {
                    sent += 1;
                } else if (status === 404 || status === 410) {
                    // Pruned, and in NEITHER count: not a delivery, and a
                    // retry is how a dead subscription becomes a permanent
                    // failing send.
                    dead.push(s.id); // subscription expired/unsubscribed — prune
                } else {
                    retryable += 1;
                    logger.warn('web-push.send_failed', {
                        component: 'web-push',
                        tenantId: ctx.tenantId,
                        status,
                    });
                }
            } catch (err) {
                if (err instanceof BlockedRequestError) {
                    // Refused at connect time or a redirect. Same event and
                    // same verdict as the gate above, so the same non-retry.
                    logger.warn('web-push.endpoint_blocked', {
                        component: 'web-push',
                        tenantId: ctx.tenantId,
                        host: new URL(s.endpoint).hostname,
                        reason: err.message,
                    });
                    return;
                }
                // No status: a transport failure, the deadline, or a stored
                // key the library cannot encrypt for.
                retryable += 1;
                logger.warn('web-push.send_failed', {
                    component: 'web-push',
                    tenantId: ctx.tenantId,
                    status: 0,
                });
            }
        }),
    );

    if (dead.length > 0) {
        try {
            await opts.prune(dead);
        } catch {
            /* prune is best-effort */
        }
    }

    return { sent, retryable };
}

/**
 * One POST to a push service; returns the status, which is all a send needs.
 *
 * `web-push` builds the encrypted request and does NOT send it. Its own
 * `sendNotification` accumulates the response in a string with no cap, from
 * inside a `data` listener where nothing here can catch a failure, and its
 * `timeout` is an idle timeout. `fetchPublicUrl` gives the send a deadline and
 * vets the address it connects to; the body is cancelled unread.
 */
async function postToPushService(s: WebSub, body: string): Promise<number> {
    const details = webpush.generateRequestDetails(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        body,
    );
    const res = await fetchPublicUrl(details.endpoint, {
        method: details.method,
        headers: Object.fromEntries(
            Object.entries(details.headers).map(([k, v]) => [k, String(v)]),
        ),
        body: details.body,
        timeoutMs: SEND_DEADLINE_MS,
        maxRedirects: 0,
    });
    await res.body?.cancel();
    return res.status;
}
