/**
 * `referral-lead-alert` — P10.5 §1b (owner ruling 2026-12-20).
 *
 * Tells the platform's staff that a would-be farm owner has asked to be
 * contacted about an access key. Every 10 minutes, ONE message per run per
 * recipient, however many leads arrived — the `notice-triage-alert` shape and
 * for its reason: the form behind it needs no credential, so a per-lead mail
 * would let anybody choose how often staff mailboxes ring.
 *
 * ## Who is told
 *
 * The ACTIVE OWNER and ADMIN members of the platform tenant
 * (`PLATFORM_TENANT_SLUG`) — the people who run the access-key console, and
 * the same population the console route admits. Each gets an e-mail AND a
 * bell notification in the platform farm (coordinator-approved 2026-12-20),
 * both batched per run; the bell row carries a per-run dedupe key so a
 * re-run of the same run cannot ring twice. No new env var: the
 * deployment already names its staff that way. Unset slug ⇒ nobody is told,
 * WARN, and nothing is stamped, so configuring it later alerts on every lead
 * filed meanwhile.
 *
 * ## What the message carries
 *
 * A COUNT and the console path. Never a name, phone or email: those are
 * encrypted at rest and a mailbox is outside that boundary. Staff open the
 * console to read them.
 *
 * ## Stamped only after a send resolves
 *
 * If every recipient's send fails, nothing is stamped and the next run tries
 * again. If at least one succeeds the leads are stamped — somebody on staff
 * has been told, which is the duty.
 */
import { env } from '@/env';
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendEmailOrFail } from '@/lib/mailer';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import prisma from '@/lib/prisma';

import type { JobRunResult, ReferralLeadAlertPayload } from './types';

const DEFAULT_BATCH = 200;
/** A platform tenant has a handful of staff; this bounds a misconfiguration. */
const MAX_RECIPIENTS = 20;

export async function runReferralLeadAlert(
    payload: ReferralLeadAlertPayload = {},
): Promise<{ result: JobRunResult }> {
    return runJob('referral-lead-alert', () => sendLeadAlert(payload));
}

async function sendLeadAlert(payload: ReferralLeadAlertPayload): Promise<{ result: JobRunResult }> {
    const startedAt = new Date();
    const finish = (scanned: number, actioned: number, skipped: number, details: Record<string, unknown>) => {
        const completedAt = new Date();
        return {
            result: {
                jobName: 'referral-lead-alert',
                jobRunId: `rla-${startedAt.getTime()}`,
                success: true,
                startedAt: startedAt.toISOString(),
                completedAt: completedAt.toISOString(),
                durationMs: completedAt.getTime() - startedAt.getTime(),
                itemsScanned: scanned,
                itemsActioned: actioned,
                itemsSkipped: skipped,
                details,
            } satisfies JobRunResult,
        };
    };

    const slug = env.PLATFORM_TENANT_SLUG?.trim();
    if (!slug) {
        logger.warn('referral-lead-alert.no_platform_tenant', {
            component: 'referral-lead-alert',
            hint: 'Set PLATFORM_TENANT_SLUG; leads wait unalerted until then.',
        });
        return finish(0, 0, 0, { skippedReason: 'no_platform_tenant' });
    }

    const waiting = await prisma.referralLead.findMany({
        where: { alertedAt: null },
        orderBy: { createdAt: 'asc' },
        take: payload.limit ?? DEFAULT_BATCH,
        // No contact field: the message carries a count, not a person.
        select: { id: true },
    });
    if (waiting.length === 0) return finish(0, 0, 0, { nothingWaiting: true });

    const staff = await prisma.tenantMembership.findMany({
        where: {
            status: 'ACTIVE',
            role: { in: ['OWNER', 'ADMIN'] },
            tenant: { slug, deletedAt: null },
        },
        take: MAX_RECIPIENTS,
        select: { tenantId: true, userId: true, user: { select: { email: true, uiLanguage: true } } },
    });
    const recipients = staff.map((m) => m.user).filter((u) => !!u.email);
    if (staff.length === 0) {
        logger.warn('referral-lead-alert.no_staff', { component: 'referral-lead-alert', waiting: waiting.length });
        return finish(waiting.length, 0, waiting.length, { skippedReason: 'no_staff' });
    }

    const consolePath = `${getAppBaseUrl()}/t/${slug}/admin/referral-leads`;
    let sent = 0;
    for (const recipient of recipients) { // guardrail-allow: n+1
        // The recipient's own language: one message each, so each can have it.
        const locale = resolveRecipientLocale(recipient.uiLanguage);
        const subject = await translateFor(locale, 'referralLeadAlert.subject', { total: waiting.length });
        const intro = await translateFor(locale, 'referralLeadAlert.intro', { total: waiting.length });
        const consoleHint = await translateFor(locale, 'referralLeadAlert.consoleHint');
        try {
            await sendEmailOrFail({
                to: recipient.email,
                subject,
                text: [intro, '', consoleHint, consolePath].join('\n'),
                purpose: 'referral-lead-alert',
            });
            sent += 1;
        } catch (err) {
            logger.error('referral-lead-alert.send_failed', {
                component: 'referral-lead-alert',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    // The bell, in the platform farm — the console's own tenant, never the
    // person's (they have none). A count and a link, as in the mail.
    let belled = 0;
    if (staff.length > 0) {
        const runKey = waiting[waiting.length - 1]!.id;
        const rows = await Promise.all(
            staff.map(async (m) => {
                const locale = resolveRecipientLocale(m.user.uiLanguage);
                return {
                    tenantId: m.tenantId,
                    userId: m.userId,
                    type: 'GENERAL' as const,
                    title: await translateFor(locale, 'referralLeadAlert.subject', { total: waiting.length }),
                    message: await translateFor(locale, 'referralLeadAlert.intro', { total: waiting.length }),
                    linkUrl: `/t/${slug}/admin/referral-leads`,
                    dedupeKey: `${m.tenantId}:referral-lead:${runKey}:${m.userId}`,
                };
            }),
        );
        try {
            belled = (await prisma.notification.createMany({ data: rows, skipDuplicates: true })).count;
        } catch (err) {
            logger.error('referral-lead-alert.bell_failed', {
                component: 'referral-lead-alert',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    // Stamped when SOMEBODY on staff was told, by mail or by the bell.
    if (sent === 0 && belled === 0) return finish(waiting.length, 0, waiting.length, { sendFailed: true });

    const stamped = await prisma.referralLead.updateMany({
        where: { id: { in: waiting.map((r) => r.id) } },
        data: { alertedAt: new Date() },
    });
    logger.info('referral-lead-alert.sent', {
        component: 'referral-lead-alert',
        waiting: waiting.length,
        recipients: recipients.length,
        sent,
        belled,
        stamped: stamped.count,
    });
    return finish(waiting.length, stamped.count, 0, { recipients: recipients.length, sent, belled });
}
