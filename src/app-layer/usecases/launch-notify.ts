/**
 * Mail platform staff that the launch went back to cohort, or would have
 * (P11.8).
 *
 * Recipients are `platformStaff()`, the same people the referral-lead alert
 * mails (owner ruling 2026-12-21). Each recipient gets the mail in their own
 * language. One inbox and no rota (#981): this mail IS the page, so it names
 * the breached signal, the figures, and the one console call that re-opens the
 * launch.
 *
 * It never throws. The rollback has already happened by the time this runs,
 * and a mail outage must not turn a completed rollback into a failed job that
 * retries it. The chain entry and the log line are the record; this mail is
 * the notification.
 */
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { sendEmailOrFail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { platformStaff } from '@/lib/platform/platform-staff';
import type { LaunchMode } from './launch';

/**
 * `moderation_backlog` is the one kind that reports NO rollback: the notice
 * queue was the only breached trigger, so the guard asks for a moderator
 * instead of closing registration (see `launch-rollback-guard`).
 */
export type RollbackNoticeKind = 'rolled_back' | 'dry_run' | 'manual' | 'moderation_backlog';

export async function notifyLaunchRollback(input: {
    kind: RollbackNoticeKind;
    reason: string;
    mode: LaunchMode;
    evidence?: Record<string, unknown>;
}): Promise<{ sent: number }> {
    let sent = 0;
    try {
        const platform = await platformStaff();
        if (!platform || platform.staff.length === 0) {
            logger.error('launch-notify.no_recipients', {
                component: 'launch-notify',
                kind: input.kind,
                configured: platform !== null,
            });
            return { sent };
        }
        const figures = Object.entries(input.evidence ?? {})
            .map(([k, v]) => `  ${k}: ${Array.isArray(v) ? v.join(',') : String(v)}`)
            .join('\n');

        for (const m of platform.staff) { // guardrail-allow: n+1 — one mail per person, in their language
            if (!m.user.email) continue;
            const locale = resolveRecipientLocale(m.user.uiLanguage);
            const subject = await translateFor(locale, `launchRollbackAlert.${input.kind}.subject`, {
                mode: input.mode,
            });
            const intro = await translateFor(locale, `launchRollbackAlert.${input.kind}.intro`, {
                reason: input.reason,
            });
            // A backlog mail reports a launch still OPEN, so the re-open hint
            // would be wrong; it asks for a moderator instead.
            const reopen = await translateFor(
                locale,
                input.kind === 'moderation_backlog'
                    ? 'launchRollbackAlert.moderation_backlog.hint'
                    : 'launchRollbackAlert.reopenHint',
            );
            try {
                await sendEmailOrFail({
                    to: m.user.email,
                    subject,
                    text: [intro, '', figures, '', reopen].join('\n'),
                    purpose: 'launch-rollback',
                });
                sent += 1;
            } catch (err) {
                logger.error('launch-notify.send_failed', {
                    component: 'launch-notify',
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }
    } catch (err) {
        logger.error('launch-notify.failed', {
            component: 'launch-notify',
            error: err instanceof Error ? err.message : String(err),
        });
    }
    logger.info('launch-notify.sent', { component: 'launch-notify', kind: input.kind, sent });
    return { sent };
}
