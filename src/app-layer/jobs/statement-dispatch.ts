/**
 * DSA Art 17 statement dispatch (P5.4b, #1595).
 *
 * Drains `StatementOfReasons` rows with `deliveredAt` NULL, sends each in the
 * RECIPIENT's language, and stamps the delivery.
 *
 * ## `StatementOfReasons` is the outbox, not `NotificationOutbox`
 *
 * The existing outbox is tenant-scoped with a non-nullable `tenantId`, and an
 * Art 17 statement is addressed to a PERSON who may hold no farm or several —
 * resolving one would be inventing a tenant for a person-scoped obligation.
 * P5.1 shaped `deliveredAt` for exactly this: "NULL until the push succeeds.
 * The gap between `createdAt` and this is the Art 17 delivery lag."
 *
 * ## The body is composed HERE, and the console's text is a draft
 *
 * Two requirements pull apart, and this is where they are reconciled:
 *
 *   - P5.1 stores the body RENDERED, because "what was sent is a fact, and
 *     re-rendering later from a since-changed template answers a different
 *     question";
 *   - Art 17 requires it in the RECIPIENT's language, which is only knowable
 *     at send time.
 *
 * So the final text is composed now — a localised wrapper around the
 * moderator's rationale — and written back with the resolved locale before
 * `deliveredAt` is stamped. That keeps "stored rendered = as sent" literally
 * true, and makes the console's `bodyRendered` a draft until this job runs.
 *
 * ## The locale fallback is `bg`, and `en` would be a bug
 *
 * `resolveRecipientLocale` narrows `User.uiLanguage` and falls back to
 * `RECIPIENT_FALLBACK_LOCALE`. That is deliberately NOT `DEFAULT_LOCALE`
 * (`'en'`), which `src/lib/i18n/locales.ts` documents as the fallback for
 * UNAUTHENTICATED surfaces. A statement recipient is a known user whose column
 * defaults to `bg`, so reaching for the unauthenticated constant would hand
 * English to a Bulgarian farmer whose preference merely failed to load — a
 * mistake the schema docblock actively invited until #686.
 *
 * ## A failed send leaves the row undelivered, and that is the point
 *
 * Nothing marks a statement delivered unless the send resolved. An undelivered
 * row stays in the queue the console surfaces, because a statement that never
 * went out is a compliance failure whose danger is that nothing else shows it:
 * the action is recorded, the notice reads ACTIONED, and the recipient simply
 * never heard.
 *
 * One failure does not abort the batch either. A single unreachable mailbox
 * must not stop every other statement that day.
 *
 * ## A failure is RECORDED, so it cannot hold the head of the queue (#2574)
 *
 * The queue used to be `deliveredAt IS NULL`, oldest first, with nothing
 * remembering a failure. A row that could never be sent — its recipient or its
 * action gone, or an account with no mailbox — was therefore read again at the
 * front of every run, and once a batch's worth of them existed no newer
 * statement was ever reached. Every new decision went unexplained behind rows
 * that could not be explained either.
 *
 * Now each failure increments `deliveryAttempts` and stamps `lastAttemptAt`:
 *
 *   - the batch is ordered by attempts FIRST, so a row never tried is always
 *     ahead of one that keeps failing, and only then oldest-first;
 *   - a row is not retried until `RETRY_BACKOFF_MS` has passed since its last
 *     failure, so a transient outage is retried without spinning;
 *   - a row that CANNOT succeed is made terminal at once (`deliveryFailedAt`),
 *     and one that fails to send `STATEMENT_MAX_ATTEMPTS` times becomes
 *     terminal too.
 *
 * ## One row this image cannot read must not stop the rest (#3785)
 *
 * After a rollback the previous image meets actions of a kind its Prisma client
 * does not know, and the client THROWS on such a row. Read as one query for the
 * batch, a single one stopped every statement on the platform. So each action
 * is read inside its own row's try. `action_unreadable` is retried for as long
 * as it lasts and never becomes terminal: the next image can read it, and the
 * ordering above already keeps it behind everything else.
 *
 * Terminal is NOT delivered. `deliveredAt` stays NULL, so the row stays in the
 * undelivered view with its failure reason beside it — the compliance gap
 * stays visible; only the retrying stops.
 */
import { randomUUID } from 'node:crypto';

import prisma from '@/lib/prisma';
import { sendEmailOrFail } from '@/lib/mailer';
import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { composeStatementBody, resolveRedressAddress } from '@/app-layer/usecases/statement-body';
import { channelNamesForActions } from '@/app-layer/usecases/statement-queue';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import type { JobRunResult } from './types';

/** How many to attempt per run. Bounded so one run cannot hold the queue. */
const DEFAULT_BATCH = 50;

/** Failed sends before a row stops being retried. Exported for the tests. */
export const STATEMENT_MAX_ATTEMPTS = 5;

/**
 * How long after a failed send before the row is tried again. An hour, so the
 * five attempts span a provider outage of several hours rather than five
 * consecutive 10-minute runs.
 */
export const STATEMENT_RETRY_BACKOFF_MS = 60 * 60 * 1000;

/** Why the last attempt failed — a code, never a provider message. */
type FailureReason = 'no_recipient' | 'no_recipient_mailbox' | 'action_missing' | 'action_unreadable' | 'send_failed';

/**
 * Record a failed attempt. `terminal` stops the retries now; otherwise the row
 * becomes terminal once it reaches `STATEMENT_MAX_ATTEMPTS`, unless it only
 * waits for an image that can read it.
 *
 * Its own try/catch: a failure to RECORD a failure must not stop the batch,
 * and the row is then simply retried as it would have been before #2574.
 */
async function recordFailure(
    row: { id: string; deliveryAttempts: number },
    reason: FailureReason,
    terminal: boolean,
    now: Date,
): Promise<void> {
    const attempts = row.deliveryAttempts + 1;
    const spent = attempts >= STATEMENT_MAX_ATTEMPTS && reason !== 'action_unreadable';
    try {
        await prisma.statementOfReasons.update({
            where: { id: row.id },
            data: {
                deliveryAttempts: attempts,
                lastAttemptAt: now,
                lastFailureReason: reason,
                ...(terminal || spent ? { deliveryFailedAt: now } : {}),
            },
        });
    } catch (err) {
        logger.warn('statement-dispatch.record_failure_failed', {
            component: 'statement-dispatch',
            statementId: row.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * The decision one statement explains, and the channel it names if it is about
 * one. One read per row, at most a batch's worth, because a read that THROWS must
 * be an answer about this row alone; see the header.
 */
async function readAction(actionId: string) {
    try {
        const action = await prisma.moderationAction.findUnique({
            where: { id: actionId },
            select: { id: true, actionKind: true, subjectId: true, rationale: true },
        });
        const channel = action
            ? (await channelNamesForActions([action])).get(action.id)
            : undefined;
        return { action, channel };
    } catch (err) {
        logger.error('statement-dispatch.action_unreadable', {
            component: 'statement-dispatch',
            actionId,
            error: err instanceof Error ? err.message : String(err),
        });
        return 'unreadable' as const;
    }
}

/** Is an older statement to the same person still to be sent? One given up on is not. */
async function olderStatementWaits(row: { recipientUserId: string; createdAt: Date }): Promise<boolean> {
    return (await prisma.statementOfReasons.count({
        where: {
            recipientUserId: row.recipientUserId,
            deliveredAt: null,
            deliveryFailedAt: null,
            createdAt: { lt: row.createdAt },
        },
    })) > 0;
}

export interface StatementDispatchPayload {
    /** Cap for this run. Defaults to 50. */
    limit?: number;
}

export async function runStatementDispatch(
    payload: StatementDispatchPayload = {},
): Promise<{ result: JobRunResult }> {
    const jobRunId = `sd-${randomUUID()}`;
    const startedAt = new Date();
    const take = payload.limit ?? DEFAULT_BATCH;

    let scanned = 0;
    let actioned = 0;
    let skipped = 0;

    // The privileged client: `StatementOfReasons` denies `app_user` for every
    // command, so there is no session context that could read this queue.
    const now = new Date();
    const pending = await prisma.statementOfReasons.findMany({
        where: {
            deliveredAt: null,
            // Terminal rows are not retried; they stay in the undelivered VIEW.
            deliveryFailedAt: null,
            // A failed row waits out its backoff before it is tried again.
            OR: [
                { lastAttemptAt: null },
                { lastAttemptAt: { lt: new Date(now.getTime() - STATEMENT_RETRY_BACKOFF_MS) } },
            ],
        },
        // FEWEST attempts first, so a row never tried is ahead of one that
        // keeps failing (#2574); then oldest first — the lag is the thing being
        // measured, and P5's exit criterion is a median handling time.
        orderBy: [{ deliveryAttempts: 'asc' }, { createdAt: 'asc' }],
        take,
        select: {
            id: true,
            actionId: true,
            recipientUserId: true,
            createdAt: true,
            deliveryAttempts: true,
        },
    });
    scanned = pending.length;

    // The recipients are read ONCE for the whole batch. A row whose recipient is
    // missing from the map is skipped below.
    //
    // `email` is decrypted by the extended client's middleware, on `findMany`
    // the same as on `findUnique`.
    const recipients = new Map(
        (await prisma.user.findMany({
            where: { id: { in: pending.map((r) => r.recipientUserId) } },
            select: { id: true, email: true, uiLanguage: true, suspendedAt: true, pseudonymisedAt: true },
        })).map((u) => [u.id, u]),
    );

    for (const row of pending) {
        try {
            const recipient = recipients.get(row.recipientUserId);

            if (!recipient?.email) {
                // No mailbox to send to. Left UNDELIVERED on purpose: this is
                // a compliance gap, not a row to tidy away, and the console's
                // undelivered view is where it has to remain visible. TERMINAL,
                // because no retry can make a mailbox appear — retrying it is
                // exactly what used to hold the head of the queue (#2574).
                skipped += 1;
                await recordFailure(row, recipient ? 'no_recipient_mailbox' : 'no_recipient', true, now);
                logger.warn('statement-dispatch.no_recipient_mailbox', {
                    component: 'statement-dispatch',
                    statementId: row.id,
                });
                continue;
            }

            const locale = resolveRecipientLocale(recipient.uiLanguage);

            // The rationale lives on the ACTION, which is where a moderator
            // wrote it. Reading it rather than trusting the draft body is what
            // makes the delivered text match the decision.
            const read = await readAction(row.actionId);
            if (read === 'unreadable') {
                skipped += 1;
                await recordFailure(row, 'action_unreadable', false, now);
                continue;
            }
            const { action, channel } = read;
            if (!action) {
                skipped += 1;
                await recordFailure(row, 'action_missing', true, now);
                logger.warn('statement-dispatch.action_missing', {
                    component: 'statement-dispatch',
                    statementId: row.id,
                    actionId: row.actionId,
                });
                continue;
            }

            if (action.actionKind === 'ACCOUNT_SUSPENSION_LIFTED') {
                // Suspended again, or erased, before «you have your account
                // back» went out: it is no longer true, so it is withdrawn
                // rather than left waiting.
                if (recipient.suspendedAt || recipient.pseudonymisedAt) {
                    await prisma.statementOfReasons.delete({ where: { id: row.id } });
                    logger.info('statement-dispatch.withdrawn', {
                        component: 'statement-dispatch',
                        statementId: row.id,
                    });
                    continue;
                }
                // Arriving BEFORE the suspension it ends, it would leave «we
                // suspended your account» as the last word.
                if (await olderStatementWaits(row)) {
                    skipped += 1;
                    continue;
                }
            }

            // One composition, shared with the auto-queue (#1667). It used to
            // be inlined here, which was right while a human typed the draft;
            // now that a statement is queued automatically from both action
            // paths there is no human, and two compositions would let the
            // console's draft drift from what is actually sent.
            const { subject, body } = await composeStatementBody(
                locale,
                action.actionKind,
                action.rationale,
                channel,
            );

            // `replyTo` is the SAME address the body names for redress, from
            // the SAME resolver (#1667).
            //
            // Art 17(3)(f) requires information on redress, and the statement
            // names an address to write to. A person who hits Reply instead of
            // copying it out lands on the deployment's sender — which on this
            // deployment bounces, because every `agrent.bg` recipient does
            // (#1760). So the route the notice named worked and the route a
            // person actually takes did not.
            //
            // Resolved rather than configured separately on purpose: two
            // sources for one address is how the body and the header come to
            // disagree, and a reply going somewhere the notice never mentioned
            // is worse than no `replyTo` at all. `null` when nothing is
            // configured, and the field is then omitted — the body's own
            // "name an address, or name none" branch already handles that
            // case, so there is nothing to point at.
            const redressAddress = resolveRedressAddress();
            await sendEmailOrFail({
                to: recipient.email,
                subject,
                text: body,
                purpose: 'statement-dispatch',
                // One statement per send here, unlike the triage digest.
                subjectType: 'StatementOfReasons',
                subjectIds: [row.id],
                ...(redressAddress ? { replyTo: redressAddress } : {}),
            });

            // Stamped only AFTER the send resolved, and the body/locale written
            // back so the stored row is what was actually delivered.
            await prisma.statementOfReasons.update({
                where: { id: row.id },
                data: { deliveredAt: new Date(), locale, bodyRendered: body },
            });
            actioned += 1;

            logger.info('statement-dispatch.delivered', {
                component: 'statement-dispatch',
                statementId: row.id,
                locale,
                // The LAG, which is the regulator-visible number.
                lagMs: Date.now() - row.createdAt.getTime(),
            });
        } catch (err) {
            // One unreachable mailbox must not stop the batch, and the row
            // stays undelivered so a later run retries it — after the
            // backoff, and behind every row not yet tried.
            skipped += 1;
            await recordFailure(row, 'send_failed', false, now);
            logger.warn('statement-dispatch.send_failed', {
                component: 'statement-dispatch',
                statementId: row.id,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    const completedAt = new Date();
    return {
        result: {
            jobName: 'statement-dispatch',
            jobRunId,
            success: true,
            startedAt: startedAt.toISOString(),
            completedAt: completedAt.toISOString(),
            durationMs: completedAt.getTime() - startedAt.getTime(),
            itemsScanned: scanned,
            itemsActioned: actioned,
            itemsSkipped: skipped,
            // `success: true` with a non-zero skip count is the honest shape:
            // the RUN worked, and the undelivered rows are the finding. A job
            // that failed on one bad mailbox would retry the whole batch and
            // re-send everything that already went out.
            details: { undeliveredAfterRun: skipped },
        },
    };
}
