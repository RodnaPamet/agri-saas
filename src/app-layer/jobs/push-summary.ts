/**
 * One push at 06:00 for everything the quiet window held back — P7.5 (#1994).
 *
 * ## Why a count and not a replay
 *
 * The owner ruled on 2026-10-21 that a suppressed push is DELIVERED when the
 * window ends, as ONE summary rather than N banners — ten notifications held
 * overnight must not become ten buzzes at 06:00, which is the pile-up quiet
 * hours exists to prevent, merely moved six hours.
 *
 * So this sends "Имате N нови известия" and opens the bell. The N is counted
 * when the job runs, from `Notification` rows that already exist — not from a
 * list assembled as they arrived. A stored list would need keeping in step
 * with reads, so somebody who cleared their bell at 02:00 would still be told
 * about ten things; a count at fire time cannot drift because there is nothing
 * to drift from. It is also why this job carries only a night key.
 *
 * ## Only what the window suppressed
 *
 * Bounded to `[22:00, 06:00)` of the night the key names, not "everything
 * unread". A notification from 21:00 already pushed normally, so including it
 * would buzz a second time about something the person may have read and
 * dismissed — the owner's second ruling, and the reason
 * `quietWindowBounds` takes the key rather than `Date.now()`: by the time this
 * runs, now is 06:00 and OUTSIDE the window it has to describe.
 *
 * ## Zero is not a failure
 *
 * A count of zero is the ordinary outcome when the person read their bell
 * overnight, and it sends nothing. That is the case worth not getting wrong:
 * "Имате 0 нови известия" at six in the morning is the push this whole design
 * is meant to avoid.
 */
import type { PushSummaryPayload } from './types';
import type { RequestContext } from '../types';
import { getPermissionsForRole } from '@/lib/permissions';
import { runInTenantContext } from '@/lib/db-context';
import { prisma } from '@/lib/prisma';
import { quietWindowBounds } from '@/lib/notifications/quiet-hours';
import { resolveDelivery } from '@/app-layer/notifications/resolve-delivery';
import { findActiveRecipient } from '@/app-layer/notifications/active-recipients';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendWebPushToUser } from '@/lib/notifications/web-push';
import { sendApnsToUser } from '@/lib/notifications/apns';
import { logger } from '@/lib/observability/logger';

function makeSystemCtx(tenantId: string, recipientUserId: string): RequestContext {
    return {
        requestId: `push-summary-${tenantId}-${recipientUserId}`,
        userId: 'system',
        tenantId,
        role: 'ADMIN',
        permissions: { canRead: true, canWrite: true, canAdmin: true, canAudit: true, canExport: false },
        appPermissions: getPermissionsForRole('ADMIN'),
    };
}

export interface PushSummaryResult {
    /** Notifications the window suppressed that are still unread. */
    count: number;
    /** Transports that accepted the summary. Zero when `count` is zero. */
    delivered: number;
}

export async function runPushSummary(payload: PushSummaryPayload): Promise<PushSummaryResult> {
    const { tenantId, recipientUserId, nightKey } = payload;
    const ctx = makeSystemCtx(tenantId, recipientUserId);
    const { start, end } = quietWindowBounds(nightKey);

    const { member, count, preference, devices } = await runInTenantContext(ctx, async (db) => {
        const n = await db.notification.count({
            where: {
                userId: recipientUserId,
                // RLS scopes the tenant; `userId` is named because a tenant's
                // notifications are per-person and one member must not be
                // summarised another's.
                createdAt: { gte: start, lt: end },
                read: false,
            },
        });
        const recipient = await findActiveRecipient(db, tenantId, recipientUserId);
        const pref = await db.userNotificationPreference.findUnique({
            where: { userId_tenantId: { userId: recipientUserId, tenantId } },
            select: { delivery: true },
        });
        const rows = await db.pushSubscription.groupBy({
            by: ['platform'],
            where: { userId: recipientUserId },
            _count: { _all: true },
        });
        const countOf = (pl: 'WEB' | 'IOS') =>
            rows.find((r) => r.platform === pl)?._count._all ?? 0;
        return {
            // A suspended person cannot open the farm the push would lead to.
            member: recipient !== null && !recipient.suspendedAt,
            count: n,
            preference: pref?.delivery ?? null,
            devices: { web: countOf('WEB'), ios: countOf('IOS') },
        };
    });

    // Asked again at SEND time, whoever enqueued this: a job can wait out a
    // night or a backlog, and a person removed in between must not be sent the
    // farm's content.
    if (!member) {
        logger.info('push.summary_suppressed', { component: 'push', nightKey, reason: 'not-a-member' });
        return { count: 0, delivered: 0 };
    }

    if (count === 0) {
        logger.info('push.summary_empty', {
            component: 'push',
            nightKey,
        });
        return { count: 0, delivered: 0 };
    }

    // Asked AGAIN, at 06:00, and this is not belt-and-braces. The night is
    // eight hours long: somebody can turn push off at 23:00, and a summary
    // that only re-checked the clock would deliver at 06:00 exactly the push
    // they had just refused. So every producer goes through `resolveDelivery`
    // and `tests/guards/one-resolve-delivery.test.ts` holds that to be true —
    // "one" is the requirement in #1994, and a second producer deciding for
    // itself is how the single decision point stops being one.
    const decision = resolveDelivery({ preference, now: new Date(), devices });

    if (decision.deferral !== null) {
        // Only reachable if this job ran so late that it landed inside the
        // NEXT night's window — a backlog of eight hours or more. Logged and
        // dropped rather than re-deferred: chaining a summary into the
        // following night would announce a window two nights old, and the
        // rows it describes are still in the bell either way.
        logger.warn('push.summary_too_late', {
            component: 'push',
            nightKey,
            count,
        });
        return { count, delivered: 0 };
    }

    if (!decision.webPush && !decision.apns) {
        logger.info('push.summary_suppressed', {
            component: 'push',
            nightKey,
            count,
            reason: decision.suppressedBecause,
        });
        return { count, delivered: 0 };
    }

    // The recipient's own language. Read OUTSIDE the tenant context: `User` is
    // a global table with no tenantId, so a tenant-scoped transaction is the
    // wrong lens for it — and `uiLanguage` is a property of the person, not of
    // their membership.
    const user = await prisma.user.findUnique({
        where: { id: recipientUserId },
        select: { uiLanguage: true },
    });
    const locale = resolveRecipientLocale(user?.uiLanguage);

    // The destination, and it MUST carry the tenant slug.
    //
    // `task.ts:972` states the convention this job was breaking: "`linkUrl` is
    // passed unchanged: it is root-relative everywhere it is built
    // (`/t/{slug}/farm-tasks/{id}` and friends), which is the rule agrent-ios
    // asked for — the server owns the shape, so correcting it never needs a
    // client release."
    //
    // This job sent a bare `/notifications`, which is not a page: the web one
    // is `src/app/t/[tenantSlug]/(app)/notifications/page.tsx`, there is no
    // root-level page, and `page-segregation.ts` lists `/notifications` among
    // the routes stored WITHOUT the `/t/[tenantSlug]` prefix. So the service
    // worker's `clients.openWindow(url)` opened a 404, and iOS had no
    // `PushLink` case and merely opened the app. Measured on production: 19 of
    // 19 `Notification.linkUrl` rows start with `/t/`, so this was the only
    // violator — and the summary that exists to deliver what a suppressed push
    // held back was the one push that led nowhere.
    //
    // An unresolvable slug sends NO link rather than the bare path. Both
    // payload fields are optional and APNs emits the key only when truthy, so
    // the push still arrives and simply does not navigate: reach without a
    // destination that goes nowhere. Agreed with the iOS session, whose reason
    // for leaving bare `/notifications` unhandled is the same one — it names no
    // farm, so there is nothing to resolve.
    const tenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { slug: true },
    });
    const link = tenant?.slug ? `/t/${tenant.slug}/notifications` : undefined;
    if (!link) {
        // The push still goes out, so without this a reader of the log cannot
        // tell a destination-less summary from a normal one.
        logger.warn('push.summary_link_unresolved', {
            component: 'push',
            nightKey,
            reason: 'tenant slug did not resolve',
        });
    }

    // One collapse key per night AND farm. A retry replaces its own banner,
    // while a second farm's summary at the same 06:00 stands beside it: one
    // browser is registered in every farm of the person, and without the farm
    // the later summary silently replaced the earlier one (#3860).
    const summaryKey = `quiet-summary-${nightKey}-${tenantId}`;

    const title = await translateFor(locale, 'push.quietSummary.title');
    // Two keys rather than one with an ICU plural. `translateFor`'s
    // interpolation is a plain `{name}` replacement — it does not evaluate
    // `{count, plural, …}`, so an ICU key reached from a job renders the raw
    // syntax. The existing server-rendered keys dodge this by using one form
    // for every count (`{count} записа`), which reads wrong at one; a push
    // whose whole body is a number deserves the grammatical form, and a count
    // of exactly one is the common case rather than an edge.
    const body = await translateFor(
        locale,
        count === 1 ? 'push.quietSummary.bodyOne' : 'push.quietSummary.bodyMany',
        { count },
    );

    let delivered = 0;
    const failures: string[] = [];
    const wanted = [
        ...(decision.webPush ? (['web'] as const) : []),
        ...(decision.apns ? (['apns'] as const) : []),
    ];
    for (const transport of wanted) {
        try {
            // #2171 — the same correction as `push-send`: `delivered += 1`
            // after a call that cannot throw counted transport functions that
            // returned, so this job's `push.summary_sent` line reported every
            // wanted transport as delivered and `failures: 0` always, however
            // many devices actually failed.
            const outcome =
                transport === 'web'
                    ? await sendWebPushToUser(ctx, recipientUserId, {
                          title,
                          body,
                          // The bell, not a specific task: the summary is
                          // about several notifications and there is no single
                          // target. See above for why it is tenant-prefixed,
                          // and why an unresolved slug sends no link at all.
                          ...(link ? { url: link } : {}),
                          tag: summaryKey,
                      })
                    : await sendApnsToUser(ctx, recipientUserId, {
                          title,
                          body,
                          ...(link ? { link } : {}),
                          collapseId: summaryKey,
                      });
            if (outcome.sent > 0) delivered += 1;
            if (outcome.retryable > 0) {
                failures.push(`${transport}: ${outcome.retryable} device send(s) failed`);
            }
        } catch (err) {
            failures.push(`${transport}: threw — ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    logger.info('push.summary_sent', {
        component: 'push',
        // The count and the night, never the prose: a summary's body is
        // displayed copy and Epic C.4 keeps that out of logs.
        nightKey,
        count,
        delivered,
        failures: failures.length,
    });

    // Deliberately does NOT throw when both transports failed, unlike
    // `push-send`. This job has `attempts: 1` — see `JOB_DEFAULTS` — because a
    // retry would either re-send the same summary seconds later or send one
    // about a window that has since closed. Throwing would buy a failure count
    // and no delivery, so the failure is logged and the bell remains the
    // fallback it has been all night.
    return { count, delivered };
}
