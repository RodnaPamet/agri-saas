/**
 * Resend delivery events — the half of #1753 that logging cannot do.
 *
 * ## Why an endpoint rather than more logging
 *
 * `sendEmail` now records what the provider ACCEPTED (#1759). That is not what
 * arrived. Delivery is asynchronous: the send resolves before the receiving
 * server has decided, and a bounce comes back minutes later.
 *
 * Measured on 2026-10-13, four times in one evening. Three DSA Art 16 alerts
 * resolved successfully, `notice-triage-alert` stamped `alertedAt` on each, and
 * all three bounced — `550 … the account or domain may not exist`. The product
 * knew nothing; diagnosing it took a Resend API call from inside the running
 * container. The fourth delivered only after the operator repointed the
 * address, and the difference was invisible from inside either way.
 *
 * So no call-site change could have caught it. The provider has to tell us.
 *
 * ## Shape follows the two existing signed webhooks
 *
 * A bare `POST` export, outside `withApiErrorHandling` — the same as
 * `/api/stripe/webhook` and `/api/storage/av-webhook`, and for a reason worth
 * stating: that wrapper applies the mutation rate limiter, and throttling a
 * provider's delivery feed would drop exactly the notifications this endpoint
 * exists to receive. Resend controls the volume, not a caller we are defending
 * against.
 *
 * It is in `PUBLIC_PATH_EXACT` because the Edge cannot authenticate it —
 * `getToken()` understands only a NextAuth cookie — and it self-authenticates
 * by signature instead. That is the Epic C.1a/b/c contract, and both halves are
 * required: #1745 is what happens when a route is argued public and never
 * added, and an opened prefix with no handler check is the inverse.
 *
 * ## The raw body is the signed input
 *
 * Raw text, never `req.json()`, read up to a cap, and verification before parsing. The
 * signature covers the bytes, so any reserialisation invalidates it — the same
 * constraint the Stripe route records.
 *
 * ## It now UNDOES one too (#1769)
 *
 * This used to end here, making a failure visible and nothing more, because
 * linking a bounce back to the `ContentReport` whose alert it was needed
 * outbound message ids persisted against what sent them. #1769 PR 1 built that
 * table; `applyDeliveryFailure` is the action.
 *
 * ## Why a failed ACTION answers non-2xx, when an ignored event answers 200
 *
 * The rule above — 200 for every verified event — is about events this route
 * deliberately does not act on, where a retry is load with no outcome. An
 * event it DOES act on is the opposite case: every action is idempotent, and
 * Resend retrying is a second chance to re-queue a DSA alert that bounced. So
 * a database failure answers 500 and is retried, while an UNCORRELATED message
 * still answers 200 — no retry will conjure a row for an email sent before the
 * recorder shipped.
 */
import { NextRequest } from 'next/server';

import { logger } from '@/lib/observability/logger';
import { jsonResponse } from '@/lib/api-response';
import { BodyTooLargeError, readTextCapped, WEBHOOK_MAX_BODY_BYTES } from '@/lib/http/capped-body';
import { env } from '@/env';
import { verifyResendSignature, parseDeliveryEvent } from '@/lib/email/resend-webhook';
import { applyDeliveryFailure } from '@/app-layer/notifications/apply-delivery-failure';

export async function POST(req: NextRequest) {
    let rawBody: string;
    try {
        rawBody = await readTextCapped(req, WEBHOOK_MAX_BODY_BYTES);
    } catch (err) {
        if (err instanceof BodyTooLargeError) {
            return jsonResponse({ error: 'payload-too-large' }, { status: 413 });
        }
        throw err;
    }

    const verdict = verifyResendSignature({
        rawBody,
        svixId: req.headers.get('svix-id'),
        svixTimestamp: req.headers.get('svix-timestamp'),
        svixSignature: req.headers.get('svix-signature'),
        // `env`, not `process.env`. `tests/unit/no-fallbacks.test.ts` forbids a
        // bare `process.env` read anywhere in `src/`, and the AV webhook's
        // allowlisted reason for having one ("must run before env validation")
        // does not apply here: nothing on this path runs before startup
        // validation, and the schema already declares this key optional, so
        // an absent secret reaches the `no-secret` branch rather than throwing.
        secret: env.RESEND_WEBHOOK_SECRET,
    });

    if (!verdict.ok) {
        // `no-secret` is 503 and the rest 401, because they are different
        // operator problems: one means this deployment has not configured the
        // feed, the other means something is posting to it that cannot sign.
        // Collapsing them would hide an unconfigured endpoint behind what
        // looks like an attack.
        const status = verdict.reason === 'no-secret' ? 503 : 401;
        logger.warn('mail.webhook_rejected', {
            component: 'resend-webhook',
            reason: verdict.reason,
            status,
        });
        return jsonResponse({ error: verdict.reason }, { status });
    }

    let payload: unknown;
    try {
        payload = JSON.parse(rawBody);
    } catch {
        // Logged, because a SIGNED body that is not JSON means the signature
        // and the parser disagree about what was sent — a provider-side change
        // or a verification bug, and either way not something to drop.
        logger.warn('mail.webhook_unreadable', {
            component: 'resend-webhook',
            reason: 'invalid-json',
            // Length only. The body is a provider payload that carries
            // recipient addresses, so it is never logged.
            bodyBytes: rawBody.length,
        });
        return jsonResponse({ error: 'invalid-json' }, { status: 400 });
    }

    const event = parseDeliveryEvent(payload);
    if (!event) {
        // ── The silent swallow this exists to remove (2026-10-21) ──
        //
        // This path returned 200 with no log at all, which is the worst of the
        // two directions at once: the provider reads success and never retries,
        // and we keep no record that it called. So a Resend event whose shape
        // `parseDeliveryEvent` does not recognise was discarded without trace.
        //
        // That made a live question unanswerable. Measured 2026-10-21 over the
        // whole observable window (Cloud Logging begins 2026-10-16): ZERO
        // entries for every one of this route's log lines, while 19
        // `mail-canary.sent` events went out in the same period. "Resend is
        // not configured to call us" and "Resend calls us with a shape we
        // cannot read" produce an identical absence, and the second one is
        // this branch.
        //
        // WARN, not info: an unrecognised delivery event is the signal whose
        // absence cost an evening on 2026-10-13, arriving in a form we drop.
        // The `type` is echoed when the payload has one, because that names
        // what to teach the parser.
        const rawType =
            payload && typeof payload === 'object' && 'type' in payload
                ? String((payload as { type?: unknown }).type)
                : null;
        logger.warn('mail.webhook_unparsed_event', {
            component: 'resend-webhook',
            // The event TYPE is a provider enum, not personal data. No other
            // field of the payload is echoed — they carry addresses.
            eventType: rawType,
            hasType: rawType !== null,
        });
        return jsonResponse({ ok: true, ignored: 'unparseable' }, { status: 200 });
    }

    if (event.isFailure) {
        // ERROR level, because this is the signal whose absence cost an
        // evening. `messageId` is the handle `mail.sent` already logs, so the
        // two lines join: one says what was accepted, this says what happened
        // to it.
        //
        // Recipient DOMAIN only, never the address — Epic C.4, and the reason
        // is sharper here than usual: a bounce feed naming addresses would
        // turn the log into a record of who was invited, who reported what,
        // and who asked to be deleted.
        logger.error('mail.bounced', {
            component: 'resend-webhook',
            event: event.type,
            messageId: event.messageId,
            recipientDomain: event.recipientDomain,
            reason: event.reason,
        });

        // No id, nothing to correlate — and no retry would help, so 200.
        if (event.messageId) {
            try {
                const outcome = await applyDeliveryFailure({
                    messageId: event.messageId,
                    kind: event.type,
                });
                logger.info('mail.bounce_action', {
                    component: 'resend-webhook',
                    messageId: event.messageId,
                    // The discriminator between "acted" and "found nothing to
                    // act on". Without it both render as one info line.
                    correlated: outcome.correlated,
                    purpose: outcome.purpose ?? null,
                    reportsRequeued: outcome.reportsRequeued ?? 0,
                    invitesMarked: outcome.invitesMarked ?? 0,
                });
            } catch (err) {
                logger.error('mail.bounce_action_failed', {
                    component: 'resend-webhook',
                    messageId: event.messageId,
                    event: event.type,
                    error: err instanceof Error ? err.message : String(err),
                });
                // 500 so Resend retries. Every action is idempotent, and a
                // silently dropped bounce is the gap #1753 measured.
                return jsonResponse({ error: 'action-failed' }, { status: 500 });
            }
        }
    } else {
        logger.info('mail.delivery_event', {
            component: 'resend-webhook',
            event: event.type,
            messageId: event.messageId,
            recipientDomain: event.recipientDomain,
        });
    }

    // 200 for every verified event, including ones this does not act on.
    // A non-2xx makes Resend retry, and retrying an event we deliberately
    // ignore is load with no outcome.
    return jsonResponse({ ok: true }, { status: 200 });
}
