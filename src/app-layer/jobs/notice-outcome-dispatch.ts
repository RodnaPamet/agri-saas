/**
 * Tell signed-in reporters what became of their notice (#3848; DSA Art 16(5)).
 *
 * The queue is `ContentReport` rows that are decided, name a reporter and have
 * no `outcomeNotifiedAt`. An anonymous notice stored nobody to tell.
 *
 * NOT `StatementOfReasons`. That table carries the Art 17 statement to the
 * person a measure falls on, its body names the measure, and the `answer`
 * clock measures it. A reporter's letter there would disclose the measure and
 * blur the figure.
 *
 * The retry rules are `statement-dispatch`'s (#2574): stamped only after the
 * send resolves, fewest attempts first, an hour between attempts, and a row
 * that cannot succeed stops being retried without ever reading as delivered.
 */
import { randomUUID } from 'node:crypto';

import {
    composeNoticeOutcome,
    DECIDED_NOTICE_STATUSES,
    type DecidedNoticeStatus,
} from '@/app-layer/usecases/notice-outcome-body';
import { resolveRedressAddress } from '@/app-layer/usecases/statement-body';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { sendEmailOrFail } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import prisma from '@/lib/prisma';

import type { JobRunResult, NoticeOutcomeDispatchPayload } from './types';

const DEFAULT_BATCH = 50;
export const NOTICE_OUTCOME_MAX_ATTEMPTS = 5;
export const NOTICE_OUTCOME_RETRY_BACKOFF_MS = 60 * 60 * 1000;

export async function runNoticeOutcomeDispatch(
    payload: NoticeOutcomeDispatchPayload = {},
): Promise<{ result: JobRunResult }> {
    const startedAt = new Date();
    let actioned = 0;
    let skipped = 0;

    const pending = await prisma.contentReport.findMany({
        where: {
            status: { in: [...DECIDED_NOTICE_STATUSES] },
            reporterUserId: { not: null },
            outcomeNotifiedAt: null,
            outcomeFailedAt: null,
            OR: [
                { outcomeLastAttemptAt: null },
                {
                    outcomeLastAttemptAt: {
                        lt: new Date(startedAt.getTime() - NOTICE_OUTCOME_RETRY_BACKOFF_MS),
                    },
                },
            ],
        },
        orderBy: [{ outcomeAttempts: 'asc' }, { createdAt: 'asc' }],
        take: payload.limit ?? DEFAULT_BATCH,
        // `detail` is not selected: the mail does not repeat the reporter's
        // words, so there is no reason to decrypt them.
        select: {
            id: true, createdAt: true, reporterUserId: true, subjectKind: true,
            reasonCode: true, status: true, outcomeAttempts: true,
        },
    });

    const reporters = new Map(
        (await prisma.user.findMany({
            // An erased account keeps its row and holds a tombstone address.
            where: { id: { in: pending.map((r) => r.reporterUserId!) }, pseudonymisedAt: null },
            select: { id: true, email: true, uiLanguage: true },
        })).map((u) => [u.id, u]),
    );

    const recordFailure = async (row: (typeof pending)[number], terminal: boolean) => {
        const attempts = row.outcomeAttempts + 1;
        try {
            await prisma.contentReport.update({
                where: { id: row.id },
                data: {
                    outcomeAttempts: attempts,
                    outcomeLastAttemptAt: startedAt,
                    ...(terminal || attempts >= NOTICE_OUTCOME_MAX_ATTEMPTS
                        ? { outcomeFailedAt: startedAt }
                        : {}),
                },
            });
        } catch (err) {
            // Failing to record a failure must not stop the batch.
            logger.warn('notice-outcome-dispatch.record_failure_failed', {
                component: 'notice-outcome-dispatch',
                reportId: row.id,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    };

    for (const row of pending) {
        try {
            const reporter = reporters.get(row.reporterUserId!);
            if (!reporter?.email) {
                skipped += 1;
                await recordFailure(row, true);
                logger.warn('notice-outcome-dispatch.no_mailbox', {
                    component: 'notice-outcome-dispatch',
                    reportId: row.id,
                });
                continue;
            }

            const { subject, body } = await composeNoticeOutcome(
                resolveRecipientLocale(reporter.uiLanguage),
                { ...row, status: row.status as DecidedNoticeStatus },
            );
            // Reply goes to the address the body names, as for a statement.
            const replyTo = resolveRedressAddress();
            await sendEmailOrFail({
                to: reporter.email,
                subject,
                text: body,
                purpose: 'notice-outcome',
                subjectType: 'ContentReport',
                subjectIds: [row.id],
                ...(replyTo ? { replyTo } : {}),
            });
            await prisma.contentReport.update({
                where: { id: row.id },
                data: { outcomeNotifiedAt: new Date() },
            });
            actioned += 1;
        } catch (err) {
            skipped += 1;
            await recordFailure(row, false);
            logger.warn('notice-outcome-dispatch.send_failed', {
                component: 'notice-outcome-dispatch',
                reportId: row.id,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    const completedAt = new Date();
    return {
        result: {
            jobName: 'notice-outcome-dispatch',
            jobRunId: `nod-${randomUUID()}`,
            success: true,
            startedAt: startedAt.toISOString(),
            completedAt: completedAt.toISOString(),
            durationMs: completedAt.getTime() - startedAt.getTime(),
            itemsScanned: pending.length,
            itemsActioned: actioned,
            itemsSkipped: skipped,
        },
    };
}
