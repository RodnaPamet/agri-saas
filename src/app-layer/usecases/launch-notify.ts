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
 *
 * The backlog mail is the exception to "the figures": it is a request to a
 * person to go and moderate, so it says how many reports wait, for how long and
 * where to open them, in plain words. The figures stay in the log line.
 */
import { getAppBaseUrl } from '@/lib/auth/app-base-url';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import type { Locale } from '@/lib/i18n/locales';
import { sendEmailOrFail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { platformStaff } from '@/lib/platform/platform-staff';
import { SOCIAL_SLO } from '@/lib/slo/social-slo';
import type { LaunchMode } from './launch';

/**
 * `moderation_backlog` is the one kind that reports NO rollback: the notice
 * queue was the only breached trigger, so the guard asks for a moderator
 * instead of closing registration (see `launch-rollback-guard`).
 */
export type RollbackNoticeKind = 'rolled_back' | 'dry_run' | 'manual' | 'moderation_backlog';

const BACKLOG = 'launchRollbackAlert.moderation_backlog';

/** The plain-words mail asking a moderator to look at the waiting reports. */
async function backlogMail(
    locale: Locale,
    slug: string,
    mode: LaunchMode,
    evidence: Record<string, unknown>,
): Promise<{ subject: string; text: string }> {
    const minutes = evidence.oldestNoticeAgeMinutes;
    // Rounded DOWN, because the copy says "more than". The threshold is the
    // floor: this mail is only sent once the oldest report has passed it.
    const hours = Math.floor(
        Math.max(typeof minutes === 'number' ? minutes : 0, SOCIAL_SLO.noticeMaxAgeMinutes) / 60,
    );
    const count = evidence.waitingNotices;
    const url = `${getAppBaseUrl()}/t/${slug}/admin/moderation`;
    const lines = [
        await translateFor(locale, `${BACKLOG}.intro`),
        '',
        // Left out when it could not be counted: the mail matters more.
        ...(typeof count === 'number' ? [await translateFor(locale, `${BACKLOG}.waiting`, { count })] : []),
        await translateFor(locale, `${BACKLOG}.oldest`, { hours }),
        '',
        await translateFor(locale, `${BACKLOG}.open`, { url }),
        '',
        await translateFor(locale, `${BACKLOG}.hint`),
        // A rehearsal opens registration to nobody, but the reports in it are
        // the real queue. So that line comes LAST and asks for the review too:
        // a mail that opened with "this is a rehearsal" would get a real report
        // ignored, and it is sent once per streak.
        ...(mode === 'rehearsal'
            ? ['', await translateFor(locale, `${BACKLOG}.rehearsal`)]
            : [await translateFor(locale, `${BACKLOG}.stillOpen`)]),
    ];
    return { subject: await translateFor(locale, `${BACKLOG}.subject`, { hours }), text: lines.join('\n') };
}

/** The mail about a rollback that happened, or that a dry run would have made. */
async function rollbackMail(
    locale: Locale,
    input: { kind: RollbackNoticeKind; reason: string; mode: LaunchMode },
    figures: string,
): Promise<{ subject: string; text: string }> {
    const subject = await translateFor(locale, `launchRollbackAlert.${input.kind}.subject`, { mode: input.mode });
    const intro = await translateFor(locale, `launchRollbackAlert.${input.kind}.intro`, { reason: input.reason });
    const reopen = await translateFor(locale, 'launchRollbackAlert.reopenHint');
    return { subject, text: [intro, '', figures, '', reopen].join('\n') };
}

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
            // A backlog mail reports a launch still OPEN, so the re-open hint
            // would be wrong; it asks for a moderator instead.
            const { subject, text } = input.kind === 'moderation_backlog'
                ? await backlogMail(locale, platform.slug, input.mode, input.evidence ?? {})
                : await rollbackMail(locale, input, figures);
            try {
                await sendEmailOrFail({
                    to: m.user.email,
                    subject,
                    text,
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
