/**
 * What a reporter is told once their notice is decided (#3848; DSA Art 16(5)).
 *
 * It says whether we acted, and never WHAT was done or to whom: the measure is
 * between us and the person it falls on, who gets their own Art 17 statement.
 * `status` is all this takes, so nothing here can name the measure.
 *
 * The labels come from the keys the report form and the moderation queue
 * already use, and the redress line from the Art 17 statement: one spelling of
 * each, read by both sides.
 */
import { env } from '@/env';
import { createDateFormatters } from '@/lib/format-date';
import type { Locale } from '@/lib/i18n/locales';
import { translateFor } from '@/lib/i18n/server-messages';

import { resolveRedressAddress } from './statement-body';

/** The two statuses that mean somebody has decided. */
export const DECIDED_NOTICE_STATUSES = ['ACTIONED', 'REJECTED'] as const;
export type DecidedNoticeStatus = (typeof DECIDED_NOTICE_STATUSES)[number];

export async function composeNoticeOutcome(
    locale: Locale,
    notice: {
        id: string;
        createdAt: Date;
        subjectKind: string;
        reasonCode: string;
        status: DecidedNoticeStatus;
    },
): Promise<{ subject: string; body: string }> {
    const address = resolveRedressAddress();
    const origin = (env.APP_URL || env.NEXTAUTH_URL || '').replace(/\/+$/, '');
    const [subject, intro, about, reason, outcome, redress, reference, list] = await Promise.all([
        translateFor(locale, 'trustSafety.outcomeMail.subject'),
        translateFor(locale, 'trustSafety.outcomeMail.intro', {
            date: createDateFormatters(locale).formatDate(notice.createdAt),
        }),
        translateFor(locale, `moderationQueue.subjectKind.${notice.subjectKind}`),
        translateFor(locale, `trustSafety.report.reason.${notice.reasonCode}`),
        translateFor(locale, `trustSafety.outcomeMail.outcome.${notice.status}`),
        address
            ? translateFor(locale, 'statementOfReasons.redress', { address })
            : translateFor(locale, 'statementOfReasons.redressNoContact'),
        translateFor(locale, 'trustSafety.outcomeMail.reference', { id: notice.id }),
        translateFor(locale, 'trustSafety.outcomeMail.list', { url: `${origin}/account/safety` }),
    ]);

    return {
        subject,
        body: [
            intro, '', `${about}: ${reason}`, '', outcome, '', redress, '', reference,
            ...(origin ? [list] : []),
        ].join('\n'),
    };
}
