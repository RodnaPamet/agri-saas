/**
 * The phone alert for a new message in «Борса» (#2929; owner, 2026-12-28).
 *
 * The direct-message push, for a conversation that HAS a farm: `push-send`
 * rather than `person-push-send`, so the farm's own notification choice, quiet
 * hours and the 06:00 farm summary apply.
 *
 * ## Several messages in a row are one banner
 *
 * `collapseKey` is the THREAD, exactly as a direct message's is the
 * conversation: a newer message replaces the banner instead of adding one.
 *
 * ## Fewer people than the «Известия» row reaches
 *
 *   - never the writer, who may be a member of both farms;
 *   - never across a person block, in either direction, with the writer or the
 *     other farm's person on the thread. Sending already refuses a block
 *     between the thread's two people; this covers a colleague of theirs, who
 *     still gets the row. A push is contact (#3065);
 *   - never somebody whom the thread's person on their OWN side has blocked:
 *     the thread is hidden from them (`requireParty`);
 *   - never a MECHANISATOR, nor a farm with «Борса» switched off: neither can
 *     open the conversation;
 *   - never an account that is suspended or leaving.
 *
 * ## The words name nothing
 *
 * No sender, crop or message text: `ExchangeMessage.body` is encrypted at rest
 * and Apple reads an alert body (#1999).
 */
import type { Role } from '@prisma/client';

import { enqueue } from '@/app-layer/jobs/queue';
import { blockedAmong, blockedByMe } from '@/app-layer/usecases/person-blocks';
import { getAvailableModulesForTenant } from '@/lib/entitlements-server';
import type { Locale } from '@/lib/i18n/locales';
import { translateFor } from '@/lib/i18n/server-messages';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { within } from '@/lib/within';

/** The person who pressed «Изпрати» waits for this, so an outage costs them at most this long. */
const QUEUE_LIMIT_MS = 2_000;

export interface ExchangePushRecipient {
    userId: string;
    role: Role;
    slug: string;
    locale: Locale;
    suspendedAt: Date | null;
    deletionRequestedAt: Date | null;
}

export interface ExchangeMessagePush {
    /** The RECIPIENTS' farm. */
    tenantId: string;
    threadId: string;
    senderUserId: string;
    /** The thread's person on the RECIPIENTS' side. */
    ownPrincipalUserId: string;
    /** The thread's person on the writer's side; often the writer. */
    otherPrincipalUserId: string;
    recipients: readonly ExchangePushRecipient[];
}

/**
 * Call after the message AND the «Известия» rows are committed. Never throws,
 * and never waits past `QUEUE_LIMIT_MS`: both are stored, and a missed alert
 * must neither fail the send nor hold it.
 */
export async function queueExchangeMessagePushes(input: ExchangeMessagePush): Promise<void> {
    try {
        await within(QUEUE_LIMIT_MS, queueAll(input));
    } catch (err) {
        warnFailed(input.threadId, err);
    }
}

async function queueAll(input: ExchangeMessagePush): Promise<void> {
    const { tenantId, threadId, senderUserId, ownPrincipalUserId, otherPrincipalUserId } = input;
    const reachable = input.recipients.filter((r) =>
        r.userId !== senderUserId
        && r.role !== 'MECHANISATOR'
        && !r.suspendedAt
        && !r.deletionRequestedAt);
    if (reachable.length === 0) return;
    if (!(await getAvailableModulesForTenant(tenantId)).includes('EXCHANGE')) return;

    // On the global client: `withTenantDb` sets neither session variable the
    // block policies read, so there every answer would be "not blocked" (#1664).
    const recipientIds = reachable.map((r) => r.userId);
    const [bySender, byOther, hiddenFrom] = await Promise.all([
        blockedAmong(prisma, senderUserId, recipientIds),
        blockedAmong(prisma, otherPrincipalUserId, recipientIds),
        blockedByMe(prisma, ownPrincipalUserId),
    ]);
    const refused = new Set([...bySender, ...byOther, ...hiddenFrom]);

    // In parallel, each on its own: one failure costs nobody else theirs.
    await Promise.all(reachable.filter((r) => !refused.has(r.userId)).map(async (r) => {
        try {
            const pushBody = await translateFor(r.locale, 'notificationInApp.exchangeMessage.pushBody');
            await enqueue('push-send', {
                tenantId,
                recipientUserId: r.userId,
                title: await translateFor(r.locale, 'notificationInApp.exchangeMessage.title'),
                body: pushBody,
                link: `/t/${r.slug}/exchange/threads/${threadId}`,
                collapseKey: `exchange-${threadId}`,
            });
        } catch (err) {
            warnFailed(threadId, err);
        }
    }));
}

function warnFailed(threadId: string, err: unknown): void {
    logger.warn('exchange.push_enqueue_failed', {
        component: 'exchange-messaging',
        threadId,
        error: err instanceof Error ? err.message : String(err),
    });
}
