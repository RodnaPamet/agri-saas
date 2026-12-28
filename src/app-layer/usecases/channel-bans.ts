/**
 * Ban one person from one channel, and lift the ban (#3785).
 *
 * The ban is `ChannelMembership.bannedAt`. P9.1 shipped the column with the
 * insert policy that refuses a banned member's post, and P11.9 the trigger that
 * stops a member clearing it; nothing WROTE it until this module. It runs on
 * the privileged client for `moderation.ts`'s reason, behind the same route
 * gates.
 *
 * ## No person is ever named by the caller
 *
 * A ban is addressed by the NOTICE and a lift by the ban's ACTION id, and both
 * read the channel and the author off the post. A post has exactly one author
 * and one channel, so unlike a suspension there is no judgement to supply, and
 * a body carrying a user id could ban somebody no notice ever concerned.
 *
 * ## Two ways to ban, because a notice is decided once
 *
 *   - `CHANNEL_BANNED` as the notice's decision (`actOnNotice`), when the ban
 *     is the whole answer. The post stays up.
 *   - `banNoticeAuthor` on a notice already ACTIONED, for the usual pair:
 *     remove the post, then ban its author. It adds a second action to the
 *     same case and leaves the notice's status alone.
 *
 * ## A ban on somebody who left still has to hold
 *
 * They could rejoin and post, so the ban creates the row that carries it. That
 * row is not a membership: it is not counted in `Channel.memberCount`, and the
 * lift deletes it rather than leaving the person joined to a channel they had
 * left. `joinedAt = bannedAt` is what marks it; a real member always joined
 * before the instant they were banned.
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';

import prisma from '@/lib/prisma';
import { lockUserRowForWrite } from '@/lib/db/user-row-lock';
import type { PrismaTx } from '@/lib/db-context';
import { appendPlatformAuditEntry } from '@/lib/audit/platform-audit-writer';
import { actorUserIdFor, moderatorRefFor, type ModerationActor } from '@/lib/auth/platform-admin';
import { codedBadRequest, codedConflict, codedNotFound } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';

import { queueStatementForAction } from './statement-queue';

/** The two outcomes that are about a person's place in a channel, not a post. */
export const CHANNEL_BAN_ACTION_KINDS = ['CHANNEL_BANNED', 'CHANNEL_BAN_LIFTED'] as const;

interface BanTarget {
    channelId: string;
    userId: string;
}

/**
 * The channel and the author a post names.
 *
 * Refuses when there is nobody to ban: the post does not exist, it is a machine
 * card, or its author's account was erased (the column then holds a pseudonym
 * no `User` row has). Recording the decision anyway would queue a statement to
 * nobody about a ban on nobody, which is #1635.
 */
async function banTargetOf(db: PrismaTx | typeof prisma, postId: string): Promise<BanTarget> {
    const post = await db.channelPost.findUnique({
        where: { id: postId },
        select: { channelId: true, authorUserId: true, kind: true },
    });
    const author = post && post.kind !== 'CARD'
        ? await db.user.findUnique({ where: { id: post.authorUserId }, select: { id: true } })
        : null;
    if (!post || !author) {
        throw codedBadRequest(
            'CHANNEL_BAN_TARGET_NOT_FOUND',
            'There is nobody to ban: the post is gone, is an automatic card, or its author no longer has an account.',
        );
    }
    return { channelId: post.channelId, userId: author.id };
}

/**
 * {@link banTargetOf} with the author's `User` row locked, and read AGAIN once
 * it is. The erasure takes the same lock first and then replaces the id on the
 * person's posts and memberships, so a ban that had waited for it would
 * otherwise write a row under the id the erasure had just removed.
 */
async function lockedBanTargetOf(tx: PrismaTx, postId: string): Promise<BanTarget> {
    await lockUserRowForWrite(tx, (await banTargetOf(tx, postId)).userId);
    return banTargetOf(tx, postId);
}

/**
 * Ban the post's author from the post's channel, on the caller's transaction.
 *
 * ONE statement, so a person leaving or joining at the same moment cannot slip
 * between a read and a write. An existing ban keeps its date, which is what an
 * appeal counts from, and returns no row: that absence is what «already
 * banned» means, never a comparison of clocks.
 */
export async function banPostAuthorOnTx(
    tx: PrismaTx,
    postId: string,
): Promise<{ newlyBanned: boolean }> {
    const { channelId, userId } = await lockedBanTargetOf(tx, postId);
    const now = new Date();
    const written = await tx.$queryRaw<Array<{ id: string }>>`
        INSERT INTO "ChannelMembership" ("id", "channelId", "userId", "joinedAt", "bannedAt")
        VALUES (${`cm-${randomUUID()}`}, ${channelId}, ${userId}, ${now}, ${now})
        ON CONFLICT ("channelId", "userId") DO UPDATE
           SET "bannedAt" = EXCLUDED."bannedAt"
         WHERE "ChannelMembership"."bannedAt" IS NULL
        RETURNING "id"`;
    return { newlyBanned: written.length > 0 };
}

/** The platform chain entry. Best-effort after the commit, as in `moderation.ts`. */
async function recordInChain(
    action: 'MODERATION_ACTION_RECORDED' | 'MODERATION_CHANNEL_BAN_LIFTED',
    actor: ModerationActor,
    details: Record<string, string | boolean | null>,
): Promise<void> {
    try {
        await appendPlatformAuditEntry({
            scope: 'moderation',
            action,
            actorUserId: actorUserIdFor(actor),
            // Never the rationale: this column is not encrypted.
            detailsJson: { ...details, moderatorRef: moderatorRefFor(actor), hasRationale: true },
        });
    } catch (err) {
        logger.error('moderation.audit_append_failed', {
            component: 'channel-bans',
            actionId: details.actionId,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * Ban the author of a post whose notice has ALREADY been acted on.
 *
 * Only an ACTIONED notice: on an undecided one the ban is a decision and
 * belongs to `actOnNotice`, which moves the status with it, and a REJECTED one
 * told its reporter that no measure was taken.
 */
export async function banNoticeAuthor(input: {
    reportId: string;
    rationale: string;
    actor: ModerationActor;
}): Promise<{ actionId: string | null; alreadyBanned: boolean }> {
    const report = await prisma.contentReport.findUnique({
        where: { id: input.reportId },
        select: { id: true, subjectKind: true, subjectId: true, status: true },
    });
    if (!report) {
        throw codedNotFound('MODERATION_NOTICE_NOT_FOUND', 'That notice no longer exists.');
    }
    if (report.subjectKind !== 'CHANNEL_POST') {
        throw codedBadRequest(
            'MODERATION_ACTION_NOT_PERFORMABLE',
            'This platform cannot carry out that outcome.',
        );
    }
    if (report.status !== 'ACTIONED') {
        throw codedConflict(
            'CHANNEL_BAN_NEEDS_ACTIONED_NOTICE',
            'Decide the notice first. A further ban can only be added to a notice that was acted on.',
        );
    }

    const actionId = `ma-${randomUUID()}`;
    const { userId } = await banTargetOf(prisma, report.subjectId);
    const { newlyBanned } = await prisma.$transaction(async (tx) => {
        const outcome = await banPostAuthorOnTx(tx, report.subjectId);
        // Asking twice is one ban: no second action, no second statement.
        if (outcome.newlyBanned) {
            await tx.moderationAction.create({
                data: {
                    id: actionId,
                    reportId: report.id,
                    moderatorRef: moderatorRefFor(input.actor),
                    actionKind: 'CHANNEL_BANNED',
                    subjectKind: 'CHANNEL_POST',
                    subjectId: report.subjectId,
                    rationale: sanitizePlainText(input.rationale),
                },
            });
        }
        return outcome;
    });
    if (!newlyBanned) return { actionId: null, alreadyBanned: true };

    await recordInChain('MODERATION_ACTION_RECORDED', input.actor, {
        actionId,
        reportId: report.id,
        actionKind: 'CHANNEL_BANNED',
        subjectKind: 'CHANNEL_POST',
        subjectId: report.subjectId,
    });
    await queueStatementForAction({
        actionId,
        recipientUserId: userId,
        actionKind: 'CHANNEL_BANNED',
        rationale: input.rationale,
        actor: input.actor,
    });
    return { actionId, alreadyBanned: false };
}

/**
 * Lift a ban, addressed by the action that recorded it.
 *
 * The mirror of `restoreRemovedContent`: a second action on the same case, a
 * chain verb of its own, and a statement telling the person. `lifted: false`
 * means there was no ban to lift, and writes nothing. That includes a ban lifted
 * once already: its id, from a tab left open, must not end a LATER ban of the
 * same person and record the lift on the wrong case.
 */
export async function liftChannelBan(input: {
    actionId: string;
    rationale: string;
    actor: ModerationActor;
}): Promise<{ liftActionId: string | null; lifted: boolean }> {
    const ban = await prisma.moderationAction.findUnique({
        where: { id: input.actionId },
        select: { id: true, actionKind: true, subjectId: true, reportId: true },
    });
    if (!ban) {
        throw codedNotFound(
            'MODERATION_ACTION_NOT_FOUND',
            'That moderation action was not found.',
        );
    }
    if (ban.actionKind !== 'CHANNEL_BANNED') {
        throw codedBadRequest('CHANNEL_BAN_NOT_A_BAN', 'That decision is not a channel ban.');
    }

    const liftActionId = `ma-${randomUUID()}`;
    const recipientUserId = await prisma.$transaction(async (tx) => {
        const { channelId, userId } = await lockedBanTargetOf(tx, ban.subjectId);
        const [alreadyLifted] = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT a."id" FROM "ModerationAction" a
              JOIN "ChannelPost" q ON q."id" = a."subjectId"
             WHERE a."actionKind" = 'CHANNEL_BAN_LIFTED' AND a."subjectKind" = 'CHANNEL_POST'
               AND q."channelId" = ${channelId} AND q."authorUserId" = ${userId}
               AND a."createdAt" >= (SELECT b."createdAt" FROM "ModerationAction" b WHERE b."id" = ${ban.id})
             LIMIT 1`;
        if (alreadyLifted) return null;
        const row = await tx.channelMembership.findUnique({
            where: { channelId_userId: { channelId, userId } },
            select: { id: true, joinedAt: true, bannedAt: true },
        });
        if (!row?.bannedAt) return null;
        // Conditional on the ban still standing, so two lifts record one.
        const where = { id: row.id, bannedAt: { not: null } };
        const { count } = row.joinedAt.getTime() === row.bannedAt.getTime()
            // The ban made this row for somebody who had left. See the header.
            ? await tx.channelMembership.deleteMany({ where })
            : await tx.channelMembership.updateMany({ where, data: { bannedAt: null } });
        if (count === 0) return null;
        await tx.moderationAction.create({
            data: {
                id: liftActionId,
                reportId: ban.reportId,
                moderatorRef: moderatorRefFor(input.actor),
                actionKind: 'CHANNEL_BAN_LIFTED',
                subjectKind: 'CHANNEL_POST',
                subjectId: ban.subjectId,
                rationale: sanitizePlainText(input.rationale),
            },
        });
        return userId;
    });
    if (recipientUserId === null) return { liftActionId: null, lifted: false };

    await recordInChain('MODERATION_CHANNEL_BAN_LIFTED', input.actor, {
        actionId: liftActionId,
        reversedActionId: ban.id,
        reportId: ban.reportId,
        subjectKind: 'CHANNEL_POST',
        subjectId: ban.subjectId,
    });
    await queueStatementForAction({
        actionId: liftActionId,
        recipientUserId,
        actionKind: 'CHANNEL_BAN_LIFTED',
        rationale: input.rationale,
        actor: input.actor,
    });
    return { liftActionId, lifted: true };
}

/** What the triage queue shows about the author of a reported channel post. */
export interface ChannelBanState {
    channelNameBg: string;
    channelNameEn: string;
    /** Whether the author is banned from that channel NOW, by any decision. */
    banned: boolean;
    /** The newest ban decision, which is what a lift names. NULL if never banned. */
    banActionId: string | null;
}

/**
 * The ban state for a page of reported posts: ONE query, keyed by post id.
 *
 * The state is the PERSON's in that channel, so a notice about another of their
 * posts shows the same ban and can lift it. A post with nobody to ban is absent
 * from the map, on `banTargetOf`'s rule.
 */
export async function channelBansForPosts(
    postIds: readonly string[],
): Promise<Map<string, ChannelBanState>> {
    if (postIds.length === 0) return new Map();
    const rows = await prisma.$queryRaw<Array<ChannelBanState & { postId: string }>>`
        SELECT p."id" AS "postId", c."nameBg" AS "channelNameBg", c."nameEn" AS "channelNameEn",
               (m."bannedAt" IS NOT NULL) AS "banned",
               (SELECT a."id" FROM "ModerationAction" a
                  JOIN "ChannelPost" q ON q."id" = a."subjectId"
                 WHERE a."actionKind" = 'CHANNEL_BANNED' AND a."subjectKind" = 'CHANNEL_POST'
                   AND q."channelId" = p."channelId" AND q."authorUserId" = p."authorUserId"
                 ORDER BY a."createdAt" DESC, a."id" DESC LIMIT 1) AS "banActionId"
          FROM "ChannelPost" p
          JOIN "Channel" c ON c."id" = p."channelId"
          JOIN "User" u ON u."id" = p."authorUserId"
          LEFT JOIN "ChannelMembership" m
                 ON m."channelId" = p."channelId" AND m."userId" = p."authorUserId"
         WHERE p."id" IN (${Prisma.join([...postIds])}) AND p."kind" <> 'CARD'`;
    return new Map(rows.map(({ postId, ...state }) => [postId, state]));
}
