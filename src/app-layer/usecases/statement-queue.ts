/**
 * Writing a DSA Art 17 statement of reasons into its outbox (#1667).
 *
 * ## Why this is not in `moderation.ts`
 *
 * `queueStatement` lived there, and both callers of the new auto-queue need
 * it: `actOnNotice` (in `moderation.ts`) and `suspendAccount` (in
 * `account-suspension.ts`). `moderation.ts` already imports
 * `suspendAccountOnTx` from `account-suspension.ts`, so having
 * `account-suspension.ts` reach back for `queueStatement` would close a cycle.
 *
 * Same move, same reason, as `moderatorRefFor` in #1674. `moderation.ts`
 * re-exports `queueStatement` so its existing importers — the console route
 * and two integration suites — are untouched.
 */
import { randomUUID } from 'node:crypto';

import prisma from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import {
    actorUserIdFor,
    moderatorRefFor,
    type ModerationActor,
} from '@/lib/auth/platform-admin';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { env } from '@/env';
import { codedBadRequest } from '@/lib/errors/types';

import { composeStatementBody, type ChannelName } from './statement-body';

/**
 * Queue a DSA Art 17 statement of reasons.
 *
 * Written with `deliveredAt` NULL. **The row IS the outbox**: the existing
 * `NotificationOutbox` is tenant-scoped with a non-nullable `tenantId`, and an
 * Art 17 statement is addressed to a PERSON who may have no farm or several —
 * resolving one would be inventing a tenant for a person-scoped obligation.
 *
 * P5.1 already shaped the column for this: "NULL until the push succeeds. The
 * gap between `createdAt` and this is the Art 17 delivery lag, which is a
 * thing a regulator can ask about." P5.4b drains it.
 *
 * Stored RENDERED rather than as a template reference, following the
 * `NotificationOutbox` precedent: what was sent is a fact, and re-rendering
 * later from a since-changed template answers a different question.
 */
export async function queueStatement(input: {
    actionId: string;
    recipientUserId: string;
    locale: string;
    /**
     * WHO queued it — #2735's second verb.
     *
     * #1619 made "decided" and "explained" two chain verbs deliberately,
     * because Art 17 makes them two obligations. PR 1 of #2735 gave
     * `MODERATION_ACTION_RECORDED` a person and left this one at
     * `actorUserId: null` — so the chain named who DECIDED and not who
     * EXPLAINED, which is the asymmetry that issue exists to remove rather
     * than relocate.
     *
     * For a statement queued automatically by `actOnNotice`, the actor is the
     * DECISION's actor: composing and queueing it is part of that person's
     * act, so attributing it to them is accurate rather than a convenience.
     * For one queued by hand through the console it is the caller.
     */
    actor: ModerationActor;
    bodyRendered: string;
}): Promise<{ statementId: string }> {
    // Both ids must name something, before a row is written (#2574's shape).
    //
    // Neither is an FK — `StatementOfReasons` references by id only — so a
    // mistyped id on the console used to queue a statement that dispatch could
    // never send: no action to read the rationale from, or no person to send
    // it to. Such a row holds a place in the queue and reads as "pending" in
    // the undelivered view, which is a false account of a legal obligation.
    // Refusing at the door is the honest answer, and the moderator can correct
    // the id while they still have it in front of them.
    //
    // Every automatic caller queues AFTER its own transaction commits, so the
    // action it just recorded is visible to this read.
    const [action, recipient] = await Promise.all([
        prisma.moderationAction.findUnique({
            where: { id: input.actionId },
            select: { id: true },
        }),
        prisma.user.findUnique({
            where: { id: input.recipientUserId },
            select: { id: true },
        }),
    ]);
    if (!action) {
        throw codedBadRequest(
            'STATEMENT_ACTION_NOT_FOUND',
            'No moderation action has that id.',
        );
    }
    if (!recipient) {
        throw codedBadRequest(
            'STATEMENT_RECIPIENT_NOT_FOUND',
            'No account has that id.',
        );
    }

    const statementId = `sor-${randomUUID()}`;
    await prisma.statementOfReasons.create({
        data: {
            id: statementId,
            actionId: input.actionId,
            recipientUserId: input.recipientUserId,
            locale: input.locale,
            bodyRendered: sanitizePlainText(input.bodyRendered),
            // deliveredAt stays NULL. P5.4b stamps it.
        },
    });
    // #1619 — the same `moderation` chain, best-effort for the same reason.
    //
    // A statement is a separate verb rather than a field on the action's entry:
    // Art 17 requires a decision to be EXPLAINED, so "decided" and "explained"
    // are two obligations and a regulator can be shown the second was met. An
    // action with no statement entry is then visible in the chain rather than
    // inferred from a missing field.
    //
    // No `afterCommit` here: `queueStatement` is a single `create` with no
    // transaction frame of its own, so `afterCommit` would fire inline anyway
    // (it runs the effect immediately when no scope is open). Calling directly
    // says that plainly instead of implying a deferral that does not happen.
    try {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action: 'MODERATION_STATEMENT_QUEUED',
            actorUserId: actorUserIdFor(input.actor),
            detailsJson: {
                statementId,
                // The same prefixed shape the action row uses, so a reader with
                // only the chain can tell a console decision from a script's
                // without joining anything.
                moderatorRef: moderatorRefFor(input.actor),
                actionId: input.actionId,
                recipientUserId: input.recipientUserId,
                locale: input.locale,
                // NOT `bodyRendered`: it is the delivered text, encrypted at
                // rest, and `detailsJson` is not an encrypted column. P5.4b
                // also replaces it at send time, so a copy here would be a
                // draft the chain presented as final.
            },
        });
    } catch (err) {
        logger.error('moderation.audit_append_failed', {
            component: 'moderation',
            statementId,
            error: err instanceof Error ? err.message : String(err),
        });
    }

    logger.info('moderation.statement_queued', {
        component: 'moderation',
        statementId,
        actionId: input.actionId,
        locale: input.locale,
    });
    return { statementId };
}

/**
 * Queue the statement for an action that was just recorded (#1667 ruling 1).
 *
 * ## Why automatic, and why from BOTH paths
 *
 * Before this, a statement existed only if a moderator opened the console and
 * typed one. #1667's measurement was that a suspension sent **nothing** — the
 * decision was taken, the account was locked, and the Art 17 obligation to
 * explain it depended on somebody remembering a second screen.
 *
 * So both paths that record a `ModerationAction` queue one: `actOnNotice`
 * (acting on a notice) and `suspendAccount` (a proactive suspension, whose
 * action row #1674 added for exactly this).
 *
 * ## NEVER throws
 *
 * A failed queue must not undo the action. The suspension is what protects the
 * farm, and a statement that could not be drafted is a compliance gap, not a
 * reason to leave harmful content up — the same ordering `suspendAccount`'s own
 * audit append already uses.
 *
 * The gap stays VISIBLE rather than silent, and by a mechanism that already
 * exists: `queueStatement`'s docblock records that a statement is a separate
 * audit verb precisely so "an action with no statement entry is visible in the
 * chain rather than inferred from a missing field". A `MODERATION_ACTION_RECORDED`
 * with no `MODERATION_STATEMENT_QUEUED` beside it IS the detection. (The
 * console view for it is P5.4 remainder and agrent backend-2's lane — there is
 * no moderation read surface at all yet, which they measured.)
 *
 * ## Composed in the recipient's language, now
 *
 * The locale comes from `User.uiLanguage` through `resolveRecipientLocale`,
 * whose fallback is `bg` rather than `DEFAULT_LOCALE` — see
 * `statement-dispatch.ts` for why handing English to a Bulgarian farmer whose
 * preference merely failed to load would be the bug.
 *
 * The result is still a DRAFT: the dispatch job recomposes through the same
 * `composeStatementBody` at send time, because a person can change their
 * language between the decision and the send.
 */
export async function queueStatementForAction(input: {
    readonly actionId: string;
    readonly recipientUserId: string;
    readonly actionKind: string;
    readonly rationale: string;
    /** The DECIDER — see `queueStatement`'s own note on why that is right. */
    readonly actor: ModerationActor;
}): Promise<{ statementId: string } | null> {
    try {
        const recipient = await prisma.user.findUnique({
            where: { id: input.recipientUserId },
            select: { uiLanguage: true },
        });
        const locale = resolveRecipientLocale(recipient?.uiLanguage);
        const { body } = await composeStatementBody(
            locale,
            input.actionKind,
            input.rationale,
            await channelNameFor(input.actionId, input.actionKind),
        );
        return await queueStatement({
            actionId: input.actionId,
            recipientUserId: input.recipientUserId,
            actor: input.actor,
            locale,
            bodyRendered: body,
        });
    } catch (err) {
        logger.error('moderation.statement_autoqueue_failed', {
            component: 'statement-queue',
            actionId: input.actionId,
            recipientUserId: input.recipientUserId,
            actionKind: input.actionKind,
            error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}

/**
 * The channel each ban decision is about, keyed by action id (#3785).
 *
 * A person may be in many channels, so «you may no longer post in a channel»
 * without its name would not say what was decided. ONE query however many are
 * asked for; every other kind of decision is absent from the map, unread.
 */
export async function channelNamesForActions(
    actions: ReadonlyArray<{ id: string; actionKind: string; subjectId: string }>,
): Promise<Map<string, ChannelName>> {
    const bans = actions.filter(
        (a) => a.actionKind === 'CHANNEL_BANNED' || a.actionKind === 'CHANNEL_BAN_LIFTED',
    );
    if (bans.length === 0) return new Map();
    const posts = await prisma.channelPost.findMany({
        where: { id: { in: bans.map((b) => b.subjectId) } },
        select: { id: true, channel: { select: { nameBg: true, nameEn: true } } },
        take: bans.length,
    });
    const byPost = new Map(posts.map((p) => [p.id, p.channel]));
    return new Map(bans.flatMap((b) => {
        const channel = byPost.get(b.subjectId);
        return channel ? [[b.id, channel] as const] : [];
    }));
}

/** The channel a ban is about (#3785); nothing is read for any other decision. */
async function channelNameFor(actionId: string, actionKind: string) {
    if (!actionKind.startsWith('CHANNEL_BAN')) return undefined;
    const action = await prisma.moderationAction.findUnique({
        where: { id: actionId },
        select: { subjectId: true },
    });
    return action
        ? (await channelNamesForActions([{ id: actionId, actionKind, ...action }])).get(actionId)
        : undefined;
}

/**
 * Who receives the statement for an action about CONTENT (#1690).
 *
 * Owner ruling: **the member who posted it** — the person whose act was
 * judged. That is what Art 17's "recipient of the service" most naturally
 * means here, and it discloses the decision to nobody who was not already a
 * party to it. The alternative, the farm's owner, would tell an owner about a
 * colleague's moderated content — close to what P5.2b decided a block must
 * never reveal, and the way #1656 was decided.
 *
 * ## Two kinds resolve, two do not — and that split is not mine
 *
 * It mirrors `captureReportSnapshot` in `trust-safety.ts`, which already
 * treats the same two as unsupported and for the same reasons:
 *
 *   LISTING   `ExchangeListing.sellerUserId`
 *   MESSAGE   `ExchangeMessage.senderUserId`
 *   PROFILE   every ACTIVE OWNER of the farm whose page it is (owner ruling
 *             2026-12-21) — a page is the farm's, not one member's post, so
 *             `resolveContentRecipients` returns them all
 *   THREAD    a thread is not POSTED. It has two parties, and the seller side
 *             deliberately has no column: `ExchangeThread`'s own comment says
 *             "the seller-side principal needs no column: it is
 *             `listing.sellerUserId`". So "the member who posted it" has no
 *             referent, and picking the inquirer would omit the other party
 *             from a decision about their conversation.
 *
 * Returning `null` leaves the action with no statement, which is VISIBLE
 * rather than silent: `queueStatement` writes `MODERATION_STATEMENT_QUEUED`
 * as a separate audit verb, so an action with no statement entry beside it in
 * the chain is exactly what a reader looks for.
 *
 * ## `subjectId` is reporter-supplied, and resolving through the owner is why
 * that is safe
 *
 * `FileReportSchema` calls `subjectId` "opaque here; the server resolves it",
 * so nothing validates it per kind. Resolving the recipient from the ROW means
 * a bogus id resolves to nothing, and a real id resolves to whoever genuinely
 * owns that row — which is the subject of the decision the moderator actually
 * saw and acted on. A mis-aimed notice is a moderator-review problem, not a
 * resolution one.
 */
/**
 * A kind this module HAS an arm for, whose row is gone — #2955.
 *
 * ## There are two silent paths out of `resolveContentRecipient`, not one
 *
 * #2955 is about the first: a kind with no arm at all falls through, logs at
 * `info` beside the legitimately recipientless kinds, and the removal happens
 * with nobody told. A derived guard now makes that unshippable.
 *
 * This is the SECOND, and it was logged by nothing. A kind we do support, whose
 * row has since been deleted, returned `null` from `row?.x ?? null` — the same
 * value the fall-through returns, reached without a single log line. So a
 * removal that explained nobody looked identical to a removal of something with
 * no recipient by design.
 *
 * A build-time guard cannot see this one: the arm EXISTS, the pairing is
 * satisfied, and the row is simply absent at the moment the statement would be
 * composed. Only a runtime signal separates it.
 *
 * ## `warn`, not `info`, and deliberately a different EVENT NAME
 *
 * `moderation.statement_recipient_unsupported` is the designed outcome for
 * `PROFILE` and `THREAD` and stays at `info` — a probe that fires on the normal
 * state is one people learn to ignore. This is a compliance gap: an Art 17
 * obligation that will not be met for a decision already recorded. Sharing the
 * event name would make the two indistinguishable in a log search, which is the
 * property the whole issue is about.
 *
 * It does NOT throw. The removal and the action row are already committed by the
 * time a statement is composed, and failing here would leave a decision
 * performed with its audit entry written and an exception on the way out — worse
 * than a loud log, and #1269's rule for the audit writer for the same reason.
 */
function missingRow(subjectKind: string, subjectId: string): null {
    logger.warn('moderation.statement_recipient_row_missing', {
        component: 'statement-queue',
        subjectKind,
        // The id, because this is a REMOVABLE kind: somebody has to be able to
        // find which decision went unexplained. It names a listing, a message or
        // a post — never a person, and no body text.
        subjectId,
    });
    return null;
}

/**
 * The subject kinds `resolveContentRecipient` HAS an arm for — #2996.
 *
 * Data rather than only branches, because a second reader now needs the same
 * answer: the unexplained-decisions view has to know for which kinds a
 * statement was ever POSSIBLE, so that a kind with no recipient by design
 * (PROFILE, THREAD) is not reported as an unexplained decision.
 *
 * **This is NOT `REMOVABLE_SUBJECT_KINDS`, though the two hold the same three
 * values today.** Removable asks "can this platform take the content down";
 * this asks "is there a person to tell". #2955's guard makes removable a
 * SUBSET of this — every removable kind must have an arm — and nothing makes
 * them equal: a kind could gain a recipient arm without becoming removable,
 * and then a filter derived from the removable list would stop seeing a gap it
 * is meant to see. Deriving from the wrong one of two coinciding lists is the
 * #1664 shape, so the view derives from this.
 *
 * `statement-recipient-kinds-match-the-arms` asserts this list against the
 * function's actual behaviour over every `ReportSubjectKind`, because a
 * constant beside the branches it describes is a second spelling until
 * something compares them.
 */
export const STATEMENT_RECIPIENT_KINDS = ['LISTING', 'MESSAGE', 'CHANNEL_POST', 'PROFILE'] as const;

/** A single resolved recipient as the plural's list shape. */
function one(id: string | null): string[] {
    return id ? [id] : [];
}

export async function resolveContentRecipient(
    subjectKind: string,
    subjectId: string,
): Promise<string | null> {
    return (await resolveContentRecipients(subjectKind, subjectId))[0] ?? null;
}

/**
 * Every person owed the Art 17 statement for an action about CONTENT.
 *
 * One person for every kind but `PROFILE`, whose subject is a FARM's public
 * page rather than something one member posted: its "responsible persons" are
 * the farm's ACTIVE OWNERs (owner ruling 2026-12-21), each told separately, in
 * their own language. Oldest membership first, so the singular
 * {@link resolveContentRecipient} gives the same answer `resolveDmRecipient`
 * does for "the person behind this farm".
 *
 * An empty list is the null of the singular form: no statement is queued, and
 * the reason is logged by the same two probes.
 */
export async function resolveContentRecipients(
    subjectKind: string,
    subjectId: string,
): Promise<string[]> {
    try {
        if (subjectKind === 'LISTING') {
            const row = await prisma.exchangeListing.findUnique({
                where: { id: subjectId },
                select: { sellerUserId: true },
            });
            return one(row?.sellerUserId ?? missingRow(subjectKind, subjectId));
        }
        if (subjectKind === 'MESSAGE') {
            const row = await prisma.exchangeMessage.findUnique({
                where: { id: subjectId },
                select: { senderUserId: true },
            });
            return one(row?.senderUserId ?? missingRow(subjectKind, subjectId));
        }
        if (subjectKind === 'CHANNEL_POST') {
            // P9.3c (#2937). WITHOUT THIS ARM THE REMOVAL STILL HAPPENS AND
            // NOBODY IS TOLD.
            //
            // `actOnNotice` guards the queue with `if (recipientUserId)`, so an
            // unknown kind resolves to null, the statement is skipped, and
            // nothing errors — the notice reads ACTIONED, the post is removed,
            // and the author never hears why. That is #2865's shape inverted:
            // there the outcome was recorded without being performed; here it
            // is performed without being explained.
            //
            // Caught by `p9-3c-channel-moderation`, which asserts the statement
            // rather than the action row for exactly that reason.
            const row = await prisma.channelPost.findUnique({
                where: { id: subjectId },
                select: { authorUserId: true },
            });
            return one(row?.authorUserId ?? missingRow(subjectKind, subjectId));
        }
        if (subjectKind === 'PROFILE') {
            // A public farm page (owner ruling 2026-12-21). The farm's ACTIVE
            // OWNERs — not every member, because publishing is an owner act
            // (`assertCanAdmin`) and a statement about the page tells a person
            // about a decision on something they answer for. Resolved on the
            // privileged client: the moderator has no tenant context, and this
            // reads two ids and nothing else.
            //
            // `subjectId` is the FarmBrand ID here, never the handle: the
            // action row carries what `resolveNoticeTarget` pinned at capture,
            // so a re-claimed handle cannot route a statement to another farm.
            const brand = await prisma.farmBrand.findUnique({
                where: { id: subjectId },
                select: { tenantId: true },
            });
            if (!brand) return one(missingRow(subjectKind, subjectId));
            const owners = await prisma.tenantMembership.findMany({
                // Never an erased sole owner (its row stays ACTIVE).
                where: { tenantId: brand.tenantId, role: 'OWNER', status: 'ACTIVE', user: { pseudonymisedAt: null } },
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: { userId: true },
                // A farm has a handful of owners at most; the bound is a
                // statement-flood guard, not a product limit.
                take: 20,
            });
            if (owners.length === 0) return one(missingRow(subjectKind, subjectId));
            return owners.map((o) => o.userId);
        }
        // THREAD — see the docblock. Logged at info, not warn: it is the
        // designed outcome for this kind today, not a fault.
        logger.info('moderation.statement_recipient_unsupported', {
            component: 'statement-queue',
            subjectKind,
        });
        return [];
    } catch (err) {
        logger.error('moderation.statement_recipient_lookup_failed', {
            component: 'statement-queue',
            subjectKind,
            error: err instanceof Error ? err.message : String(err),
        });
        return [];
    }
}
