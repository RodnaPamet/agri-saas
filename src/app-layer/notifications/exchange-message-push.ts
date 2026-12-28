/**
 * The phone alerts from «Борса»: a new message, and a new interest in an offer
 * (#2929; owner, 2026-12-28).
 *
 * The direct-message push, for something that HAS a farm: `push-send` rather
 * than `person-push-send`, so the farm's own notification choice, quiet hours
 * and the 06:00 farm summary apply.
 *
 * ## Several in a row are one banner
 *
 * `collapseKey` is the THREAD, exactly as a direct message's is the
 * conversation: a newer message replaces the banner instead of adding one. For
 * an interest it is the LISTING, which is where every one of them opens.
 *
 * ## Fewer people than the «Известия» row reaches
 *
 *   - never the writer (or the person interested), who may be a member of both
 *     farms;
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
 * No sender, crop, amount or message text: `ExchangeMessage.body` is encrypted
 * at rest and Apple reads an alert body (#1999).
 */
import type { Role } from '@prisma/client';

import { enqueue } from '@/app-layer/jobs/queue';
import { blockedAmong, blockedByMe } from '@/app-layer/usecases/person-blocks';
import { getAvailableModulesForTenant } from '@/lib/entitlements-server';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';
import { isLocale } from '@/lib/i18n/locales';
import { translateFor } from '@/lib/i18n/server-messages';
import { logger } from '@/lib/observability/logger';
import { prisma } from '@/lib/prisma';
import { within } from '@/lib/within';

/** The person who pressed the button waits for this, so an outage costs them at most this long. */
const QUEUE_LIMIT_MS = 2_000;

/** An ACTIVE membership of the recipients' farm, one per person. */
export interface ExchangePushRecipient {
    role: Role;
    user: {
        id: string;
        uiLanguage: string | null;
        suspendedAt: Date | null;
        deletionRequestedAt: Date | null;
    };
    tenant: { slug: string };
}

/** What each alert says, by its thread or listing id. */
const ALERTS = {
    message: (slug: string, threadId: string) => ({
        copy: 'notificationInApp.exchangeMessage',
        link: `/t/${slug}/exchange/threads/${threadId}`,
        collapseKey: `exchange-${threadId}`,
    }),
    interest: (slug: string, listingId: string) => ({
        copy: 'notificationInApp.exchangeInterest',
        link: `/t/${slug}/exchange/my-listings#listing-${listingId}`,
        collapseKey: `exchange-interest-${listingId}`,
    }),
};

export interface ExchangePush {
    kind: keyof typeof ALERTS;
    /** The thread of a message, the listing of an interest. */
    id: string;
    /** The RECIPIENTS' farm. */
    tenantId: string;
    senderUserId: string;
    /** The thread's person on the RECIPIENTS' side: for an interest, who listed the offer. */
    ownPrincipalUserId: string;
    /** The thread's person on the writer's side; often the writer. */
    otherPrincipalUserId: string;
    recipients: readonly ExchangePushRecipient[];
}

/**
 * Call after the message or interest AND the «Известия» rows are committed.
 * Never throws, and never waits past `QUEUE_LIMIT_MS`: both are stored, and a
 * missed alert must neither fail the request nor hold it.
 */
export async function queueExchangePushes(input: ExchangePush): Promise<void> {
    try {
        await within(QUEUE_LIMIT_MS, queueAll(input));
    } catch (err) {
        warnFailed(input, err);
    }
}

async function queueAll(input: ExchangePush): Promise<void> {
    const { tenantId, senderUserId, ownPrincipalUserId, otherPrincipalUserId } = input;
    const reachable = input.recipients.filter((r) =>
        r.user.id !== senderUserId
        && r.role !== 'MECHANISATOR'
        && !r.user.suspendedAt
        && !r.user.deletionRequestedAt);
    if (reachable.length === 0) return;
    if (!(await getAvailableModulesForTenant(tenantId)).includes('EXCHANGE')) return;

    // On the global client: `withTenantDb` sets neither session variable the
    // block policies read, so there every answer would be "not blocked" (#1664).
    const recipientIds = reachable.map((r) => r.user.id);
    const [bySender, byOther, hiddenFrom] = await Promise.all([
        blockedAmong(prisma, senderUserId, recipientIds),
        blockedAmong(prisma, otherPrincipalUserId, recipientIds),
        blockedByMe(prisma, ownPrincipalUserId),
    ]);
    const refused = new Set([...bySender, ...byOther, ...hiddenFrom]);

    // In parallel, each on its own: one failure costs nobody else theirs.
    await Promise.all(reachable.filter((r) => !refused.has(r.user.id)).map(async (r) => {
        try {
            const { copy, link, collapseKey } = ALERTS[input.kind](r.tenant.slug, input.id);
            const locale = isLocale(r.user.uiLanguage) ? r.user.uiLanguage : RECIPIENT_FALLBACK_LOCALE;
            const pushBody = await translateFor(locale, `${copy}.pushBody`);
            await enqueue('push-send', {
                tenantId,
                recipientUserId: r.user.id,
                title: await translateFor(locale, `${copy}.title`),
                body: pushBody,
                link,
                collapseKey,
            });
        } catch (err) {
            warnFailed(input, err);
        }
    }));
}

function warnFailed({ kind, id }: ExchangePush, err: unknown): void {
    logger.warn('exchange.push_enqueue_failed', {
        component: 'exchange',
        kind,
        id,
        error: err instanceof Error ? err.message : String(err),
    });
}
