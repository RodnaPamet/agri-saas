/**
 * Whom the «@» picker may offer in one channel (#3858).
 *
 * A PRIVILEGED read, and it has to be one: `channel_membership_select` admits
 * the caller's own row only (P9.1's recursion rule), so under their context
 * this list is always empty. That makes the `WHERE` below the whole fence, and
 * every line of it withholds somebody:
 *
 *   - the caller is an unbanned MEMBER, checked first in their own context;
 *   - the person is an unbanned member of THIS channel;
 *   - their profile is PUBLISHED with a name. An unpublished name is not
 *     returned, and neither is the fact that such a person is here;
 *   - the account is not suspended, closed, erased, or waiting to be deleted
 *     (that person was told they stop being visible at once, #1655);
 *   - nobody the caller blocked, and nobody who blocked the caller. The
 *     answer says nothing of either.
 *
 * The caller must type {@link MENTION_QUERY_MIN_LENGTH} characters and gets at
 * most {@link MENTION_RESULTS_MAX} people, with no "there are more": it finds a
 * person, it does not list a channel. The route adds the rate limit.
 */
import { assertMayPost } from '@/app-layer/usecases/channels';
import { blockedByMe, whoHasBlockedMe } from '@/app-layer/usecases/person-blocks';
import type { UserContext } from '@/app-layer/types';
import {
    MENTION_QUERY_MAX_LENGTH,
    MENTION_QUERY_MIN_LENGTH,
    MENTION_RESULTS_MAX,
} from '@/lib/channels/mention-limits';
import { runInUserContext } from '@/lib/db-context';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import prisma from '@/lib/prisma';

export interface MentionablePerson {
    readonly userId: string;
    readonly displayName: string;
}

/** `%`, `_` and `\\` are letters somebody typed, not wildcards. */
const asLiteral = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`);

export async function findMentionable(
    ctx: UserContext,
    channelId: string,
    rawQuery: string,
): Promise<MentionablePerson[]> {
    const q = rawQuery.trim();
    if (q.length < MENTION_QUERY_MIN_LENGTH) {
        throw codedBadRequest(
            'SEARCH_TOO_SHORT',
            `Search for at least ${MENTION_QUERY_MIN_LENGTH} characters.`,
        );
    }
    if (q.length > MENTION_QUERY_MAX_LENGTH) {
        throw codedBadRequest(
            'SEARCH_TOO_LONG',
            `Search for at most ${MENTION_QUERY_MAX_LENGTH} characters.`,
        );
    }

    // Closed BEFORE the privileged read below, so neither waits for a second
    // connection while holding the first (#1191).
    const hidden = await runInUserContext(ctx, async (tx) => {
        const channel = await tx.channel.findUnique({
            where: { id: channelId },
            select: { archivedAt: true },
        });
        if (!channel) throw codedNotFound('CHANNEL_NOT_FOUND', 'That channel does not exist.');
        if (channel.archivedAt) throw codedBadRequest('CHANNEL_ARCHIVED', 'That channel is closed.');
        // Zero, not the channel's own number: looking somebody up is not a post.
        await assertMayPost(tx, channelId, ctx.userId, 0);
        return [
            ...(await blockedByMe(tx, ctx.userId)),
            ...(await whoHasBlockedMe(tx, ctx.userId)),
        ];
    });

    return prisma.$queryRaw<MentionablePerson[]>`
        SELECT m."userId" AS "userId", btrim(p."displayName") AS "displayName"
        FROM "ChannelMembership" m
        JOIN "PersonProfile" p ON p."userId" = m."userId"
        JOIN "User" u ON u."id" = m."userId"
        WHERE m."channelId" = ${channelId}
          AND m."bannedAt" IS NULL
          AND m."userId" <> ${ctx.userId}
          AND m."userId" <> ALL(${hidden}::text[])
          AND p."published"
          AND btrim(p."displayName") <> ''
          AND p."displayName" ILIKE ${`%${asLiteral(q)}%`}
          AND u."suspendedAt" IS NULL
          AND u."deletionRequestedAt" IS NULL
          AND u."terminatedAt" IS NULL
          AND u."pseudonymisedAt" IS NULL
        ORDER BY p."displayName" ASC, m."userId" ASC
        LIMIT ${MENTION_RESULTS_MAX}
    `;
}
