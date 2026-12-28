/**
 * Channels — the core operations. P9.3a (#2937).
 *
 * The directory, joining and leaving, the feed, and posting with slow mode.
 * Threads, mentions, «Въпрос»/«Решено» and moderation are P9.3b–d.
 *
 * ## PERSON-SCOPED, which decides every query in this file
 *
 * Channel policies key on `app.user_id`, which ONLY `runInUserContext` sets.
 * `runInTenantContext` sets `app.actor_user_id` and deliberately not that one,
 * so a tenant-context read here returns ZERO ROWS WITH NO ERROR — #1664
 * verbatim, where `UserBlock`'s policy keyed on one variable while the
 * enforcement ran under the other and blocking silently stopped working.
 *
 * The one tenant-scoped piece in P9.2's rule — suggesting channels from a
 * farm's crops and oblast — is `channel-suggestions.ts`. `listChannels` calls
 * it BEFORE its own transaction, and it returns CANDIDATES and joins nobody.
 *
 * ## POSTING runs in USER context, and that is better than the DM arrangement
 *
 * P8.2 had to make sending a direct message PRIVILEGED, because the request
 * rule reads `Conversation.lastMessageAt` and the insert has to stamp it — a
 * user-context write could not, and a `SECURITY DEFINER` trigger turned out to
 * cross RLS for a reason nobody declared (the `role` GUC does not change
 * inside one, so the write rode the definer's `rolsuper`).
 *
 * A channel post has no such column. `channel_post_insert`'s WITH CHECK reads
 * `ChannelMembership`, a DIFFERENT table, so the insert runs as the caller and
 * **all three of P9.10's access rules are enforced by the DATABASE**:
 *
 *   * `authorUserId` = the session   → a forged author cannot post
 *   * a membership row exists        → a non-member cannot post
 *   * that row's `bannedAt` is NULL  → a banned member cannot post
 *
 * That is strictly stronger than enforcing them here, because the usecase is
 * the layer a refactor removes.
 *
 * ## JOINING is privileged, and the reason is `memberCount`
 *
 * `Channel.memberCount` is DENORMALISED because `channel_membership_select`
 * admits the caller's own row only (the recursion rule — a policy admitting
 * "every member of a channel I am in" must ask that table whether I am in it,
 * which Postgres refuses). So a member cannot count the others, and the
 * counter has to be maintained by whoever writes the membership.
 *
 * A user-context insert could write the row and not the counter, leaving it
 * wrong with nothing detecting it. So `ChannelMembership` has no `app_user`
 * INSERT arm and both writes happen in one privileged transaction.
 *
 * ## SLOW MODE is here and NOT in SQL, deliberately
 *
 * It compares a post against OTHER ROWS OF `ChannelPost`, which is the shape
 * that recurses inside a policy on that table. So it is a usecase check, and
 * it is a THROTTLE rather than a security control — two concurrent posts can
 * both pass it. That race is acceptable for a rate limit and would not be for
 * an access rule, which is why the access rules are in the WITH CHECK and this
 * is not.
 *
 * P5.5a's shape: a reduced BUDGET, never a cooldown that makes a legitimate
 * first session feel broken. Per CHANNEL rather than per account, because the
 * knob is the operator's — `Channel.slowModeSeconds`, a column so a channel
 * being flooded can be slowed without a deploy.
 */
import { prisma } from '@/lib/prisma';
import {
    TRAILING_PUSH_GRACE_MS,
    claimChannelPushSlot,
    noteHeldChannelPush,
    releaseChannelPushSlot,
} from '@/lib/channels/push-throttle';
import { CHANNEL_SEARCH_MAX_LENGTH, CHANNEL_SEARCH_MIN_LENGTH } from '@/lib/channels/search-limits';
import type { PersonPushSendPayload } from '@/app-layer/jobs/types';
import {
    resolveActingFarmId,
    resolveFarmNames,
    resolvePublishedNames,
} from './person-attribution';
import { runInUserContext } from '@/lib/db-context';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import { ExchangeRepository } from '@/app-layer/repositories/exchange';
import type { PrismaTx } from '@/lib/db-context';
import { afterCommit } from '@/lib/db/after-commit';
import { codedBadRequest, codedConflict, codedForbidden, codedNotFound } from '@/lib/errors/types';
import { publishChannelActivityEvent } from '@/lib/notifications/notification-bus';
import { enqueue } from '@/app-layer/jobs/queue';
import { jobIdFor } from '@/app-layer/jobs/job-id';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { channelKeysForFarm } from '@/app-layer/usecases/channel-suggestions';
import { blockedAmong, blockedByMe } from '@/app-layer/usecases/person-blocks';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { retractedPostData } from '@/lib/privacy/retracted-content';
import { getStorageProvider } from '@/lib/storage';
import {
    composeListingCardBody,
    unavailableListingCardBody,
    type ListingCardFacts,
} from '@/lib/channels/listing-card-body';
import type { UserContext } from '@/app-layer/types';

/** Matches `DM_MAX_BODY_LENGTH`. A channel post is not an essay. */
export const CHANNEL_POST_MAX_LENGTH = 4000;

/**
 * How many people one post may mention — P9.3 (#2937).
 *
 * Enforced HERE and not in SQL: counting the mention rows already inserted for
 * a post is a query against the table the policy would be guarding, which is
 * the shape Postgres refuses. So `channel_post_mention_insert` bounds WHO may
 * write one (only a post's author) and this bounds HOW MANY.
 */
export const CHANNEL_MENTION_MAX = 5;

/**
 * «Полезно» — the one reaction a post takes (#3858). `ChannelPostReaction.emoji`
 * could hold more; the reads count this one, so a second kind would need a
 * decision rather than a new caller.
 */
export const HELPFUL_EMOJI = '\u{1F44D}';

/** Feed page size, and the ceiling a caller may ask for. */
export const CHANNEL_FEED_PAGE_SIZE = 50;
export const CHANNEL_FEED_MAX_PAGE_SIZE = 100;

/**
 * A media post's caption: the same sanitising and length cap as a post body,
 * but optional — a photo or a voice note alone is a complete post (#3209).
 *
 * The media routes read the multipart `body` field as a raw string, and
 * `channel-media.ts` stored it after a `.trim()` only, so a caption skipped
 * both controls `cleanBody` applies to every other post — into a column that
 * is public and searchable.
 */
export function cleanCaption(raw: string | null | undefined): string | null {
    if (raw == null) return null;
    const caption = sanitizePlainText(raw);
    if (!caption) return null;
    if (caption.length > CHANNEL_POST_MAX_LENGTH) {
        throw codedBadRequest('CHANNEL_POST_TOO_LONG', 'That post is too long.');
    }
    return caption;
}

function cleanBody(raw: string): string {
    const body = sanitizePlainText(raw);
    if (!body) {
        throw codedBadRequest('CHANNEL_POST_REQUIRED', 'A post cannot be empty.');
    }
    if (body.length > CHANNEL_POST_MAX_LENGTH) {
        throw codedBadRequest('CHANNEL_POST_TOO_LONG', 'That post is too long.');
    }
    return body;
}

/**
 * The post this author already wrote under `idempotencyKey`, or null (#3195).
 *
 * A send whose answer was lost and is tapped again carries the same key; the
 * first post is returned instead of a second one being written. Read on the
 * privileged client: `ChannelPost` is public anyway, and the lookup is bounded
 * by (author, key). A key reused for a DIFFERENT channel or parent is a client
 * bug, refused rather than answered with an unrelated post.
 *
 * Exported for the photo and voice routes in `channel-media.ts`, which write
 * `ChannelPost` rows of their own and must replay the same way (#3195).
 */
export async function replayOf(
    authorUserId: string,
    idempotencyKey: string | undefined,
    target: { channelId: string; parentPostId: string | null },
): Promise<{ id: string; createdAt: Date } | null> {
    if (!idempotencyKey) return null;
    const prior = await prisma.channelPost.findUnique({
        where: { authorUserId_idempotencyKey: { authorUserId, idempotencyKey } },
        select: { id: true, createdAt: true, channelId: true, parentPostId: true },
    });
    if (!prior) return null;
    if (prior.channelId !== target.channelId || prior.parentPostId !== target.parentPostId) {
        throw codedConflict('IDEMPOTENCY_KEY_REUSED', 'That key was already used for a different post.');
    }
    return { id: prior.id, createdAt: prior.createdAt };
}

/**
 * Run a keyed write; when two sends with the same key race, the loser's unique
 * violation is answered with the winner's post rather than a 500 (#3195).
 */
export async function withReplayOnRace<T>(
    authorUserId: string,
    idempotencyKey: string | undefined,
    target: { channelId: string; parentPostId: string | null },
    write: () => Promise<T>,
    fromReplay: (r: { id: string; createdAt: Date }) => T,
): Promise<T> {
    try {
        return await write();
    } catch (err) {
        if (!idempotencyKey || (err as { code?: string } | null)?.code !== 'P2002') throw err;
        const replay = await replayOf(authorUserId, idempotencyKey, target);
        if (!replay) throw err;
        return fromReplay(replay);
    }
}

export interface ChannelListItem {
    readonly id: string;
    readonly key: string;
    readonly nameBg: string;
    readonly nameEn: string;
    readonly kind: string;
    readonly memberCount: number;
    readonly slowModeSeconds: number;
    /** Whether the CALLER is a member. Derived from their own row only. */
    readonly joined: boolean;
    /** Whether the caller is banned. Shown so a ban is not a silent refusal. */
    readonly banned: boolean;
    /**
     * Whether the caller has muted this channel — #3042.
     *
     * NULL for a channel the caller has not joined, for `unreadCount`'s
     * reason: a mute is a property of a membership, and `false` would read as
     * "joined and hearing about it".
     */
    readonly muted: boolean | null;
    /**
     * Top-level posts since the caller's read cursor — #2990.
     *
     * **NULL for a channel the caller has not joined**, never 0. A count for a
     * channel you are not in is meaningless, and 0 would read as "joined and
     * caught up" — the two states a badge most needs to tell apart.
     */
    readonly unreadCount: number | null;
    /**
     * This channel fits the farm the caller named, and they have not joined it
     * (#3858). Always `false` when no farm was named. A hint and nothing more:
     * joining stays the person's own press.
     */
    readonly suggested: boolean;
}

/**
 * The channel directory.
 *
 * Readable by any authenticated caller including non-members, which is the
 * departure from a conversation: P9.2 cannot suggest a channel nobody can
 * read, and nobody joins one they cannot look into first. `channel_select`
 * admits on session presence for exactly this.
 *
 * `joined` and `banned` come from the caller's OWN membership row — the only
 * one `channel_membership_select` admits — so this is one query per caller and
 * not a per-channel loop (query-shape D1).
 *
 * `tenantSlug` is the farm the caller has open, and it changes only
 * `suggested`. It comes from the client, so `resolveActingFarmId` checks it
 * against an ACTIVE membership and refuses a farm the caller is not in. Both
 * reads run before the transaction, so neither wants a second connection while
 * the first is held (#1191).
 */
export async function listChannels(
    ctx: UserContext,
    opts: { tenantSlug?: string | null } = {},
): Promise<ChannelListItem[]> {
    const farmId = await resolveActingFarmId(ctx.userId, opts.tenantSlug);
    const fits = farmId ? await channelKeysForFarm(farmId) : null;
    return runInUserContext(ctx, async (tx) => {
        const [channels, mine] = await Promise.all([
            tx.channel.findMany({
                where: { archivedAt: null },
                orderBy: [{ memberCount: 'desc' }, { key: 'asc' }],
                take: 200,
                select: {
                    id: true, key: true, nameBg: true, nameEn: true,
                    kind: true, memberCount: true, slowModeSeconds: true,
                },
            }),
            // The caller's own rows. ONE query, then a map — not a lookup per
            // channel, which is the N+1 the D1 guardrail refuses.
            tx.channelMembership.findMany({
                select: { channelId: true, bannedAt: true, mutedAt: true },
            }),
        ]);
        const byChannel = new Map(mine.map((m) => [m.channelId, m]));
        const unread = await unreadByChannel(tx, mine.length);
        return channels.map((c) => {
            const m = byChannel.get(c.id);
            return {
                ...c,
                kind: String(c.kind),
                joined: m !== undefined,
                banned: m?.bannedAt != null,
                // NULL for a non-member, like `unreadCount` — see the type.
                muted: m === undefined ? null : m.mutedAt !== null,
                // NULL, not 0, for a channel the caller has not joined — see
                // `ChannelListItem`.
                unreadCount: m === undefined ? null : (unread.get(c.id) ?? 0),
                // A ban keeps its membership row, so this is never true on one.
                suggested: m === undefined && fits?.has(c.key) === true,
            };
        });
    });
}

/** A closed channel the caller is in: enough to read what was written there. */
export interface ClosedChannel {
    readonly id: string;
    readonly key: string;
    readonly nameBg: string;
    readonly nameEn: string;
    readonly banned: boolean;
}

/**
 * The closed channels the caller is a member of. `listChannels` leaves a closed
 * channel out, and a screen that finds no row cannot tell a member, whose
 * photos and voice notes stay readable, from somebody the route will refuse.
 */
export async function listMyClosedChannels(ctx: UserContext): Promise<ClosedChannel[]> {
    return runInUserContext(ctx, async (tx) => {
        const rows = await tx.channelMembership.findMany({
            where: { userId: ctx.userId, channel: { archivedAt: { not: null } } },
            orderBy: { joinedAt: 'desc' },
            take: 200,
            select: { bannedAt: true, channel: { select: { id: true, key: true, nameBg: true, nameEn: true } } },
        });
        return rows.map((r) => ({ ...r.channel, banned: r.bannedAt !== null }));
    });
}

/**
 * Unread top-level posts per JOINED channel, in ONE query — #2990.
 *
 * ## Why this is raw SQL, and why that is the smaller evil
 *
 * The threshold is PER ROW: each membership carries its own `lastReadAt`, so
 * there is no `groupBy` that expresses it — a grouped count can filter on one
 * `createdAt` boundary, not on a different one per channel. The alternatives
 * were a count per channel, which is the N+1 the D1 guardrail refuses, or
 * fetching every post newer than the EARLIEST cursor and counting in memory,
 * which is an unbounded read to answer a bounded question.
 *
 * So the database does it, joined against the caller's own membership rows.
 * P5.5b's anti-join is the precedent, and the thing that made it careful does
 * not apply here: it had to hand rows back to PRISMA because
 * `ContentReport.detail` is encrypted and raw SQL would have scored
 * ciphertext. `ChannelPost.body` is PLAINTEXT (P9.1, so P9.7 can search it)
 * and nothing here reads a body at all — this returns counts.
 *
 * ## RLS still applies, and it is what scopes the join
 *
 * Running inside `runInUserContext`, so `channel_membership_select` admits the
 * caller's OWN rows only — which is why the join needs no `userId` predicate
 * of its own and could not be widened by forgetting one. `app.user_id` is set
 * by that runner; a tenant context would set `app.actor_user_id` instead and
 * this would silently count zero (#1664).
 *
 * ## The five rules the count obeys
 *
 * **Top-level only.** `parentPostId IS NULL`, because the badge means "N new
 * posts in the feed you are about to open" and the feed filters exactly that.
 * Counting replies would badge activity opening the channel does not show —
 * and because the cursor is a TIME, the badge would then clear anyway, which
 * is a lie that covers its own tracks. A reply you should know about reaches
 * you through the mention/reply push instead (#2987): the badge is feed
 * activity, the notification is about you.
 *
 * **Not the caller's own posts.** Posting must not badge the channel you
 * posted in.
 *
 * **A never-read channel counts from `joinedAt`, not from the beginning.**
 * `COALESCE(m."lastReadAt", m."joinedAt")`. Reading NULL as "-infinity" hands
 * a brand-new member of a 2,000-post channel a badge of 2,000; you are not
 * unread on posts from before you joined. This gives `joinedAt` its first
 * reader. CLAUDE.md's P9.5 section called it "the one field nothing reads,
 * which is what made 'lossless' sound plausible" — corrected in this change,
 * because all three columns on the row are load-bearing now and leaving costs
 * the boundary the first unread count is measured from as well as the cursor.
 *
 * **A hidden post is not unread, it is gone.** The same three removal columns
 * `toPostView` collapses. Counting one produces a badge that reading can never
 * clear, because the post it counts will never appear in the feed.
 *
 * **Nor is a post by somebody the reader has blocked (#3857).** The feed leaves
 * it out through `blockedByMe`; this is the same rule in SQL, for the same
 * reason. `user_block_select` admits the reader's own blocks here.
 *
 * ## The count is deliberately blind to `body`
 *
 * It filters on the removal columns, the parent, the author and the time, and
 * on nothing about content. That is a decision rather than an omission, and
 * P9.6 is what makes it worth stating: a post whose content is a photograph or
 * a voice note has an EMPTY body and is perfectly good new activity, so an
 * `AND body <> ''` would silently stop badging exactly the posts a farmer is
 * most likely to care about.
 *
 * It also sidesteps the trap that filter would carry once `body` is nullable:
 * a comparison with NULL yields NULL rather than true, so `body <> ''` drops
 * NULL rows without saying so. The discriminator for "no text" against
 * "removed" is the pair (`body`, `deleted`) at the VIEW boundary, which is
 * `toPostView`'s business — not a count's.
 */
async function unreadByChannel(
    tx: PrismaTx,
    memberships: number,
): Promise<Map<string, number>> {
    // No memberships, no query. Not an optimisation: the SQL below would
    // return an empty set anyway, and skipping it keeps the directory read at
    // two queries for the common case of a person who has joined nothing.
    if (memberships === 0) return new Map();

    const rows = await tx.$queryRaw<{ channelId: string; unread: bigint }[]>`
        SELECT m."channelId" AS "channelId", COUNT(p.id) AS unread
        FROM "ChannelMembership" m
        JOIN "ChannelPost" p
          ON p."channelId" = m."channelId"
         AND p."parentPostId" IS NULL
         AND p."deletedAt" IS NULL
         AND p."removedByModerationAt" IS NULL
         AND p."autoHiddenAt" IS NULL
         AND p."authorUserId" <> m."userId"
         AND p."createdAt" > COALESCE(m."lastReadAt", m."joinedAt")
         AND NOT EXISTS (
             SELECT 1 FROM "UserBlock" b
             WHERE b."blockerUserId" = m."userId" AND b."blockedUserId" = p."authorUserId"
         )
        GROUP BY m."channelId"
    `;
    // `COUNT` comes back as a bigint and JSON cannot carry one — an unconverted
    // value serialises as `TypeError: Do not know how to serialize a BigInt`,
    // which surfaces as a 500 on a directory read rather than as a bad count.
    return new Map(rows.map((r) => [r.channelId, Number(r.unread)]));
}

/**
 * Move the caller's read cursor on their own membership row — #2990.
 *
 * ## The cursor only moves FORWARD, and that is the whole guard
 *
 * `lastReadAt: { lt: at }` in the `where`, which is `markReadFor`'s precedent
 * in `exchange-messaging.ts` verbatim. A stale client — a tab left open, a
 * phone replaying a queued call — must not move the cursor backwards, because
 * that resurrects read posts as unread and the operator cannot tell a real new
 * post from a reappearing old one.
 *
 * Unlike the exchange, there is no create branch: `ChannelMembership` exists
 * because the person joined, and a non-member has nothing to mark. A missing
 * row is therefore a REFUSAL rather than an insert — `channel_membership_update`
 * would not admit the write anyway, and an insert here would be a second
 * membership writer, which `channels-are-never-auto-joined` refuses by name.
 *
 * ## `updateMany`, and the count is the answer
 *
 * `update` on a composite unique would throw when the row is absent OR when
 * the guard excludes it, and those are different outcomes: not a member
 * (refuse) against already at or ahead of `at` (nothing to do, and fine).
 * `updateMany` returns a count, so the two are distinguishable without
 * catching an error to tell them apart — and a zero count is checked against a
 * separate membership read rather than assumed to mean one of them.
 */
/**
 * Mute or unmute a channel for the caller — #3042.
 *
 * ## The column was honoured and unwritable, which is the defect
 *
 * P9.1 declared `ChannelMembership.mutedAt` and #2987 made it MEAN something:
 * `reachableTargets` filters on it for every mention and every reply, so a
 * muted member is not pushed to. Nothing could set it. A mute control on the
 * phone would have done nothing and looked exactly like a working one — which
 * is the sentence #2987 was filed about, arriving back at the same column from
 * the other side.
 *
 * It was orphaned rather than merely unbuilt: #2990 excluded it because "a
 * mute with no push is inert", pointing at #2987, and that PR shipped the push
 * and went green without a writer. The exclusion was correct when written and
 * its premise then went false — a scoping argument with the same expiry as a
 * safety one.
 *
 * ## No monotonic guard, unlike the read cursor next door
 *
 * `markChannelRead` guards with `lastReadAt: { lt: now }` because a cursor has
 * an ORDER and a stale client must not drag it backwards. A mute is a TOGGLE:
 * there is no later-or-earlier about it, so the same guard would be ceremony
 * copied for its shape rather than its reason — and it would make unmuting
 * impossible, since clearing the column is not "moving forward".
 *
 * What does transfer is the `updateMany`-and-count idiom. `update` on a
 * composite unique throws when the row is absent, and a non-member muting a
 * channel is a REFUSAL rather than an insert: an insert here would be a second
 * `ChannelMembership` writer, which `channels-are-never-auto-joined` refuses
 * by name, and `channel_membership_update` would not admit it anyway.
 *
 * ## Unmute writes NULL; it does not delete the row
 *
 * The row also carries `lastReadAt` and `joinedAt`, so deleting it to unmute
 * would silently discard the read cursor and the boundary the first unread
 * count is measured from — P9.5's "leaving is not lossless", reached by
 * accident instead of by a Leave button.
 *
 * ## Idempotent, and the stored state is what comes back
 *
 * Muting a muted channel is not an error and does not re-stamp `mutedAt`: that
 * timestamp is when the person chose silence, and an idempotent call must not
 * rewrite history to report success. So a no-op returns the STORED value
 * rather than echoing the request — #2990's lesson, where a function that
 * echoes its input cannot report that it did nothing.
 *
 * ## It takes effect on the NEXT publish, not retroactively
 *
 * `reachableTargets` reads `mutedAt` when a post is made, so muting does not
 * withdraw a push already enqueued. Worth stating because "I muted it and
 * still got one" is otherwise a bug report rather than a race nobody can
 * close: the alternative is re-checking the mute inside the job, which would
 * make a mute at 23:59 silently cancel a notification somebody was already
 * being told about.
 */
export async function setChannelMuted(
    ctx: UserContext,
    channelId: string,
    muted: boolean,
    now: Date = new Date(),
): Promise<{ muted: boolean; mutedAt: string | null }> {
    return runInUserContext(ctx, async (tx) => {
        const changed = await tx.channelMembership.updateMany({
            // Only rows whose state actually differs, so `count` distinguishes
            // "changed it" from "already like that" without a second read in
            // the common case.
            where: muted ? { channelId, mutedAt: null } : { channelId, mutedAt: { not: null } },
            data: { mutedAt: muted ? now : null },
        });

        if (changed.count > 0) {
            return { muted, mutedAt: muted ? now.toISOString() : null };
        }

        // Either not a member, or already in the requested state. Only the
        // first is an error, so ask which rather than inferring it.
        const mine = await tx.channelMembership.findFirst({
            where: { channelId },
            select: { mutedAt: true },
        });
        if (mine === null) throw codedNotFound('CHANNEL_NOT_JOINED', 'Not a member');

        return {
            muted: mine.mutedAt !== null,
            mutedAt: mine.mutedAt?.toISOString() ?? null,
        };
    });
}

export async function markChannelRead(
    ctx: UserContext,
    channelId: string,
    now: Date = new Date(),
): Promise<{ lastReadAt: string }> {
    return runInUserContext(ctx, async (tx) => {
        const moved = await tx.channelMembership.updateMany({
            where: {
                channelId,
                // A NULL cursor must match, and `{ lt: now }` does NOT match
                // NULL — this is where `markReadFor`'s precedent stops
                // transferring. In the exchange the whole ROW is absent until
                // the first read, so its create branch covers the case; here
                // the row exists from the moment somebody joins, with
                // `lastReadAt` NULL. Without this arm the FIRST mark-read on
                // every channel wrote nothing and reported the caller's own
                // timestamp back as though it had — a badge that never
                // cleared, and a function that lied about why.
                //
                // Measured: three cases in `p9-unread-counts` failed on it,
                // and the tell was the returned value being the timestamp
                // sent rather than the one stored.
                OR: [{ lastReadAt: null }, { lastReadAt: { lt: now } }],
            },
            data: { lastReadAt: now },
        });

        if (moved.count === 0) {
            // Either not a member, or the stored cursor is already at or ahead
            // of `now`. Only the first is an error, so ask which.
            const mine = await tx.channelMembership.findFirst({
                where: { channelId },
                select: { lastReadAt: true },
            });
            if (mine === null) throw codedNotFound('CHANNEL_NOT_JOINED', 'Not a member');
            // Already ahead: report the STORED value, so a client that sent a
            // stale `now` learns the real cursor instead of being told its own
            // number back.
            return { lastReadAt: (mine.lastReadAt ?? now).toISOString() };
        }

        return { lastReadAt: now.toISOString() };
    });
}

/**
 * Join a channel.
 *
 * PRIVILEGED, because it maintains `Channel.memberCount` in the same
 * transaction as the membership row — see the header. Idempotent: joining
 * twice is not an error and does not double-count, which `@@unique([channelId,
 * userId])` makes checkable rather than hoped for.
 *
 * A BANNED member rejoining stays banned. The row survives a ban precisely so
 * that a rejoin cannot escape it, and this must not clear `bannedAt` — the
 * unban is a moderator's act (P9.3c), never a side effect of the banned person
 * pressing a button.
 */
export async function joinChannel(
    ctx: UserContext,
    channelId: string,
): Promise<{ joined: boolean; alreadyMember: boolean }> {
    return prisma.$transaction(async (tx) => {
        const channel = await tx.channel.findUnique({
            where: { id: channelId },
            select: { id: true, archivedAt: true },
        });
        if (!channel) {
            throw codedNotFound('CHANNEL_NOT_FOUND', 'That channel does not exist.');
        }
        if (channel.archivedAt) {
            throw codedBadRequest('CHANNEL_ARCHIVED', 'That channel is closed.');
        }

        const existing = await tx.channelMembership.findUnique({
            where: { channelId_userId: { channelId, userId: ctx.userId } },
            select: { id: true },
        });
        if (existing) return { joined: true, alreadyMember: true };

        await tx.channelMembership.create({
            data: { channelId, userId: ctx.userId },
        });
        // Atomic with the row above. An increment computed in JS would lose a
        // concurrent join; `increment` is one statement in the database.
        await tx.channel.update({
            where: { id: channelId },
            data: { memberCount: { increment: 1 } },
        });
        return { joined: true, alreadyMember: false };
    });
}

/**
 * Leave a channel. Privileged for `memberCount`'s sake, like joining.
 *
 * A BANNED member cannot leave (owner ruling 2026-12-21). The ban lives on the
 * membership row, so deleting that row used to lift it: leave, rejoin, and
 * `joinChannel` minted a fresh unbanned row. The row therefore survives, and
 * the refusal is a code of its own rather than a silent no-op — a Leave that
 * reported success while the channel stayed in the list would read as a bug.
 * The database holds the same line: `channel_membership_moderation_guard`
 * refuses an `app_user` DELETE of a banned row, so a user-context path that
 * forgot this check cannot escape the ban either.
 */
export async function leaveChannel(ctx: UserContext, channelId: string): Promise<void> {
    await prisma.$transaction(async (tx) => {
        const membership = await tx.channelMembership.findUnique({
            where: { channelId_userId: { channelId, userId: ctx.userId } },
            select: { id: true, bannedAt: true },
        });
        // Idempotent: leaving something you are not in is not an error, and
        // reporting one would tell a caller whether somebody else's membership
        // exists if the id were ever guessable.
        if (!membership) return;
        if (membership.bannedAt != null) {
            throw codedForbidden(
                'CHANNEL_BANNED_CANNOT_LEAVE',
                'You were banned from this channel, so it stays in your list.',
            );
        }

        // Conditional on there still being no ban, so one recorded after the read
        // above is not deleted with the row (#3785).
        const { count } = await tx.channelMembership.deleteMany({
            where: { id: membership.id, bannedAt: null },
        });
        if (count === 0) return;
        await tx.channel.update({
            where: { id: channelId },
            // `decrement` floors at nothing in SQL, so a counter that has
            // drifted below zero would go negative. Clamped on read instead of
            // guarded here, because a guard would need the count first and that
            // is the read this avoids.
            data: { memberCount: { decrement: 1 } },
        });
    });
}

/**
 * A post's attachment — P9.6 (#2940), the DM shape with a duration.
 *
 * The BYTES are not here: they come from
 * `GET /api/social/channel-posts/{id}/attachment`, which authorises by
 * MEMBERSHIP while the post itself is readable by any authenticated caller. So
 * a non-member sees that a post carries a recording and cannot fetch it, which
 * is deliberate and is why the client must not render a player for them.
 *
 * `durationMs` is the author's DECLARED length, validated against the two-minute
 * cap and never measured — see `channel-media.ts` for why the byte ceiling is
 * the enforceable bound. It is null for a photograph.
 */
export interface ChannelPostAttachmentView {
    readonly mime: string;
    readonly bytes: number;
    readonly durationMs: number | null;
}

/**
 * A machine-written card's data, for the reader to compose (P9.4, #2938).
 *
 * `payload` is deliberately `unknown`-ish rather than a union of the four card
 * shapes: the kinds are added one phase at a time, and a union here would make
 * every future kind a breaking change to this type for every consumer. The
 * CLIENT narrows on `kind`, which is the discriminator.
 */
export interface ChannelCardView {
    readonly kind: string;
    readonly payload: Record<string, unknown> | null;
    /**
     * TRUE when a LISTING card's listing is no longer available — withdrawn,
     * sold, expired, removed by a moderator or frozen by a deletion request
     * (owner ruling 2026-12-21). Its facts are then NULL in `payload` and the
     * body is the «no longer available» sentence. Always false for the other
     * kinds. Resolved at READ time from the live listing, because a card is
     * written once and never updated.
     */
    readonly unavailable: boolean;
}

export interface ChannelPostView {
    readonly id: string;
    readonly authorUserId: string;
    /**
     * EMPTY STRING rather than null, which keeps every client unchanged while
     * the column is nullable (P9.6).
     *
     * An empty body is ambiguous on its own — a photo-only post and a removed
     * one both have none — and `deleted` is what separates them: `''` with
     * `deleted: false` is a post whose content is its attachment.
     */
    readonly body: string;
    readonly kind: string;
    readonly createdAt: Date;
    readonly deleted: boolean;
    /**
     * When a «Въпрос» was marked «Решено», or null (#2961).
     *
     * `setQuestionResolved` has written this column since P9.3b and NOTHING
     * returned it, so a resolved question was byte-identical to an open one
     * through every read path — the write was unobservable and no UI could
     * render the state the roadmap names. Only `QUESTION` may carry it; it is
     * null on a `POST` and a `CARD` by construction rather than by filtering.
     */
    readonly resolvedAt: Date | null;
    /** P9.6 — null when the post is text only, or when it is hidden. */
    readonly attachment: ChannelPostAttachmentView | null;
    /**
     * P9.4 — the card, or null for a post somebody wrote (#2938).
     *
     * Returned TOGETHER with its payload rather than as a bare `cardKind`,
     * and that is deliberate: the payload is the only thing that makes a card
     * renderable, so exposing the kind alone would leave `cardPayloadJson` a
     * column nothing reads. #2961 is what that costs — `resolvedAt` was
     * written from P9.3b and returned by no read path, so the state the
     * roadmap named was unobservable through the API.
     *
     * The FACTS only. The framing copy is the reader's, from
     * `channels.card.*`, because one channel is read in both languages.
     *
     * Null on a HIDDEN card for the same reason the body is emptied: a card
     * taken down by moderation must not serve its headline through a
     * different field.
     */
    readonly card: ChannelCardView | null;
    /**
     * How many replies hang off this post (#2961).
     *
     * Here so a feed can show that a thread EXISTS without a request per
     * post, which is the N+1 the D1 guardrail refuses. It counts every reply
     * including hidden ones, matching how the feed itself reports a hidden
     * post rather than omitting it: a count that shrank when a moderator
     * hid one reply would tell every reader that something had been removed.
     */
    readonly replyCount: number;
    /**
     * «Полезно» (#3858): how many people, and whether the caller is one. Never
     * WHO, and zero on a hidden post, by the same collapse as the body.
     */
    readonly helpful: { readonly count: number; readonly mine: boolean };
    /**
     * Who wrote it — name and farm (#2989), or null on a hidden post.
     *
     * The owner decided (2026-11-12) that a channel post shows name + farm,
     * e.g. «Иван Петров, ЗК Победа». Both halves are independently absent:
     *
     * - `displayName` is null until the person has set one AND published it.
     *   `PersonProfile.published` defaults false, so this is null for
     *   everybody on day one — zero rows existed in production when this was
     *   built — and the fallback is the FARM ALONE rather than an id or
     *   «Анонимен». An id is unusable and a placeholder invites the reader to
     *   think the person is hiding.
     * - `farmName` is null when the post recorded no farm. See
     *   `ChannelPost.authorTenantId` for the three different truths that
     *   produce it; all three render as the name alone.
     *
     * Both null is a legitimate state and renders as neither — which is why
     * `authorUserId` stays on this view, so a client has something stable to
     * key a reply or a report on without having a name to show.
     *
     * NULL ON A HIDDEN POST — owner ruling, relayed 2026-11-12: "no author
     * line on a removed post, its time only". The body is already emptied,
     * and naming a person above content nobody can read attributes an
     * accusation to them; the timestamp stays, so the gap is still placed in
     * time. It cannot leak WHICH removal applied, because the three collapse
     * into `deleted` before this point.
     */
    readonly author: {
        readonly displayName: string | null;
        readonly farmName: string | null;
        /**
         * The handle of the farm the author posted AS, where that farm has a
         * PUBLISHED page — #3043, for agrent-ios #596.
         *
         * It is what makes a direct message startable from a post: the open
         * route takes a handle, and until now a post carried a farm's NAME and
         * no way to address it.
         *
         * NOT an address for the AUTHOR. A DM to a farm reaches that farm's
         * active owner (P8.2, owner ruling 2026-11-06), who may be somebody
         * else entirely — the field name invites the opposite reading, which is
         * why this says so here as well as at the call site.
         *
         * Null when the farm has no published page, and null for the whole
         * `author` object on a hidden post, which is the point of it living
         * in here.
         */
        readonly farmHandle: string | null;
    } | null;
}

/**
 * Names and farms for one PAGE of posts, resolved in two queries — #2989.
 *
 * TWO QUERIES FOR A PAGE, NEVER ONE PER POST. A Prisma read inside a loop is
 * what the D1 guardrail refuses, and P9.3d's auto-hide had to be rewritten
 * into exactly this shape after its first draft tripped it. So: collect the
 * distinct ids from the rows already in hand, one `findMany` each, two maps.
 *
 * ## `published: true` is the control, and it is the ONLY control
 *
 * `PersonProfile` has row-level security DISABLED — measured on the migrated
 * database, not inferred: `relrowsecurity` is false, and the P6 migration
 * that created it says "no policy, because nothing reaches it under
 * app_user". This function is the reader that comment says did not exist, so
 * nothing in the database will withhold an UNPUBLISHED display name if this
 * `where` stops asking for one. That is the inverted posture P5.6a names,
 * where RLS is usually the backstop and here the clause is the whole fence —
 * which is why the test asserts an unpublished profile is NOT rendered rather
 * than only that a published one is. #3007 proposes the policy that would
 * make the database the backstop again.
 *
 * ## Why these two tables can be read on the caller's own client
 *
 * Both are outside RLS (`Tenant` likewise measured false), so this runs on
 * the same `tx` the feed is already using, inside the same transaction, with
 * no bypass and no second pool connection — #1191's P0.8 deadlock is reached
 * by taking a second connection while holding one, which is exactly what a
 * privileged read here would do.
 *
 * `Tenant.name` is plaintext and NOT NULL, so a farm that resolves always has
 * a name. `displayName` is nullable even on a published row, so a published
 * profile with no name set still renders the farm alone.
 */
interface AuthorBook {
    readonly names: ReadonlyMap<string, string>;
    readonly farms: ReadonlyMap<string, string>;
    /** tenantId → the farm's handle, present only where its page is published. */
    readonly handles: ReadonlyMap<string, string>;
    /** The posts the CALLER found useful. */
    readonly helpful: ReadonlySet<string>;
}

/**
 * tenantId → farm handle, for farms whose page is published — #3043.
 *
 * ## It DELEGATES, because this rule already had a spelling
 *
 * `ExchangeRepository.listPublishedFarmBrands` has answered "which of these
 * tenants are reachable by handle" since the exchange attributed listings. My
 * first draft asked the question again here, against `PublicFarmProfile`
 * instead of `FarmBrand.published` — a second spelling of one rule, which is
 * the #1664 class, and the divergence would have been a DISCLOSURE difference:
 * the exchange and the channels disagreeing about whether a farm is publicly
 * reachable.
 *
 * It also had the weaker argument. Mine was "the projection is what
 * `/f/{handle}` serves, so a brand published without one hands out a dead
 * handle". The exchange's is about WITHDRAWAL and is the one that matters in
 * practice: `published: true` means a farm taking its page down stops being
 * returned, so attribution reverts on the next read with nothing to back-fill
 * and no listing left naming a page that 404s. Reuse keeps both surfaces on
 * whichever answer that method gives.
 *
 * ## PRIVILEGED and OUTSIDE the transaction, and both halves are forced
 *
 * `FarmBrand` is tenant-scoped, so read through the feed's `runInUserContext`
 * transaction it returns **zero rows, silently** — that runner sets
 * `app.user_id` and deliberately not `app.tenant_id`. #1664's shape, and it is
 * how the first draft of this feature passed all four of its NEGATIVE cases
 * while both positives failed: a resolution that returns null for everything
 * is indistinguishable from one that is correctly conservative.
 *
 * And it cannot be called from inside that transaction, because a privileged
 * read there takes a SECOND pool connection while the first is held —
 * #1191's P0.8 deadlock. `postToChannel`'s mention resolution sits outside its
 * transaction for the same reason.
 *
 * Its own reason string rather than the exchange's: the rule is shared, the
 * READER is not, and `exchange-farm-attribution` in a bypass log would name
 * the wrong surface.
 */
async function resolveFarmHandles(
    tenantIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
    if (tenantIds.length === 0) return new Map();

    return runWithoutRls({ reason: 'channel-author-farm-handle' }, async (db) => {
        const brands = await ExchangeRepository.listPublishedFarmBrands(db, [...tenantIds]);
        return new Map(brands.map((b) => [b.tenantId, b.handle]));
    });
}

/**
 * A LISTING card's state, resolved from the LIVE listing — owner ruling
 * 2026-12-21.
 *
 * ## Why at read time
 *
 * `channel-cards` writes a LISTING card once and nothing updates it. A listing
 * that is later withdrawn, sold, expired, removed by a moderator or frozen by
 * a deletion request (#1655, whose notice promises the seller "stops being
 * visible to other farms straight away") would otherwise stay advertised in
 * an oblast channel for as long as the channel is scrolled. So every read
 * asks the listing, and the card's FACTS come from the live row rather than
 * from the payload written on the day.
 *
 * ## The four hidden states are the generator's own `where`
 *
 * `status: ACTIVE`, `suppressedForDeletionAt`, `removedByModerationAt` and
 * `expiresAt` — the same four `generateListingCards` writes against, so a card
 * cannot read as live for a listing the generator would refuse to write.
 *
 * ## ONE query per page, privileged, outside the transaction
 *
 * `in:` over the page's listing ids — never a read per card (the D1 rule).
 * `ExchangeListing` is tenant-scoped and the channel reads run in a USER
 * context, so a scoped read returns zero rows SILENTLY (#1664's shape) — every
 * card would read as unavailable. And a privileged read inside the feed's
 * transaction would take a second pool connection while the first is held
 * (#1191), which is why this runs after it closes, beside
 * `resolveFarmHandles`. The answer's SHAPE is the four displayable facts and
 * nothing else: no seller, no tenant, no description.
 */
interface LiveListingCard {
    readonly facts: ListingCardFacts;
    readonly side: string;
    readonly body: string;
}

interface ListingBook {
    /** listingId → the live card, present ONLY when the listing is visible. */
    readonly live: ReadonlyMap<string, LiveListingCard>;
    /** The «no longer available» fallback body. */
    readonly unavailableBody: string;
}

/** The listing id a LISTING card names, or null. */
function listingIdOfCard(r: { cardKind?: unknown; cardPayloadJson?: unknown }): string | null {
    if (r.cardKind == null || String(r.cardKind) !== 'LISTING') return null;
    const p = r.cardPayloadJson as Record<string, unknown> | null | undefined;
    const id = p?.listingId;
    return typeof id === 'string' && id.length > 0 ? id : null;
}

async function resolveListingCards(
    rows: readonly { cardKind?: unknown; cardPayloadJson?: unknown }[],
    now: Date = new Date(),
): Promise<ListingBook> {
    const ids = [
        ...new Set(rows.map(listingIdOfCard).filter((id): id is string => id !== null)),
    ];
    const hasListingCard = rows.some((r) => r.cardKind != null && String(r.cardKind) === 'LISTING');
    const unavailableBody = hasListingCard ? await unavailableListingCardBody() : '';
    if (ids.length === 0) return { live: new Map(), unavailableBody };

    const listings = await runWithoutRls({ reason: 'channel-listing-card-state' }, (db) =>
        db.exchangeListing.findMany({
            where: {
                id: { in: ids },
                status: 'ACTIVE',
                suppressedForDeletionAt: null,
                hiddenForSuspensionAt: null,
                removedByModerationAt: null,
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            select: {
                id: true,
                commodity: true,
                side: true,
                quantityTonnes: true,
                pricePerTonne: true,
                priceCurrency: true,
            },
            // Bounded by the page: one card names one listing.
            take: ids.length,
        }),
    );

    const live = new Map<string, LiveListingCard>();
    for (const l of listings) {
        const facts: ListingCardFacts = {
            commodity: l.commodity,
            quantityTonnes: l.quantityTonnes.toString(),
            pricePerTonne: l.pricePerTonne === null ? null : l.pricePerTonne.toString(),
            priceCurrency: l.priceCurrency,
        };
        live.set(l.id, { facts, side: String(l.side), body: await composeListingCardBody(facts) });
    }
    return { live, unavailableBody };
}

/** Everything `toPostView` needs beyond the row. */
interface ViewBook extends AuthorBook {
    readonly listings: ListingBook;
}

/**
 * The privileged half of a page's book, resolved AFTER the transaction closes:
 * farm handles and live listing state, in parallel — see each resolver for why
 * neither may run inside the user-context transaction.
 */
async function completeBook(
    authors: AuthorBook,
    rows: readonly {
        authorTenantId: string | null;
        cardKind?: unknown;
        cardPayloadJson?: unknown;
    }[],
): Promise<ViewBook> {
    const tenantIds = [
        ...new Set(rows.map((r) => r.authorTenantId).filter((id): id is string => id != null)),
    ];
    const [handles, listings] = await Promise.all([
        resolveFarmHandles(tenantIds),
        resolveListingCards(rows),
    ]);
    return { ...authors, handles, listings };
}

async function resolveAuthors(
    tx: Pick<typeof prisma, 'personProfile' | 'tenant' | 'channelPostReaction'>,
    readerId: string,
    rows: readonly { id: string; authorUserId: string; authorTenantId: string | null }[],
): Promise<AuthorBook> {
    // The rules are `person-attribution`'s, shared with direct messages, so
    // the two surfaces cannot disagree about whose name may be shown.
    const [names, farms, mine] = await Promise.all([
        resolvePublishedNames(tx, rows.map((r) => r.authorUserId)),
        resolveFarmNames(tx, rows.map((r) => r.authorTenantId)),
        // One query for the page; the COUNTS come with the posts themselves.
        tx.channelPostReaction.findMany({
            where: { userId: readerId, emoji: HELPFUL_EMOJI, postId: { in: rows.map((r) => r.id) } },
            select: { postId: true },
            take: rows.length,
        }),
    ]);
    return { names, farms, handles: new Map(), helpful: new Set(mine.map((m) => m.postId)) };
}

/**
 * The columns `toPostView` needs — spelled ONCE, for THREE readers.
 *
 * Extracted by #3030, which added the third: the feed, a thread, and now a
 * single post by id for the permalink. It was two inline copies before, and
 * P9.6 had already had to add its four `attachment*` columns to both — the
 * note it left on them says why that matters: *"a shape that differed between
 * the feed and a thread is how the collapse rule drifts (#2961)."*
 *
 * The failure mode a third hand-written copy invites is the one the other
 * backend session named while P9.6 was in flight: a select of your own
 * COMPILES and then yields `attachment: null` for every post. Nothing errors,
 * nothing is missing from the type, and the posts simply lose their
 * attachments. One constant makes that impossible rather than careful.
 *
 * `_count.replies` is in here because every reader wants it and Prisma folds
 * it into the same statement — the N+1 the D1 guardrail refuses, avoided by
 * construction rather than by remembering. `@@index([parentPostId])` serves
 * it.
 */
const POST_VIEW_SELECT = {
    id: true, authorUserId: true, authorTenantId: true,
    channelId: true, parentPostId: true,
    body: true, kind: true,
    createdAt: true, deletedAt: true,
    removedByModerationAt: true, autoHiddenAt: true,
    resolvedAt: true,
    attachmentKey: true, attachmentMime: true,
    attachmentBytes: true, attachmentDurationMs: true,
    cardKind: true, cardPayloadJson: true,
    _count: { select: { replies: true, reactions: { where: { emoji: HELPFUL_EMOJI } } } },
} as const;

/**
 * A LISTING card's view, from the LIVE listing — or null for any other row.
 *
 * The payload is rebuilt EXPLICITLY (never a spread of the stored JSON) with
 * the same keys the generator writes, so iOS reads the shape it always has.
 * An unavailable listing keeps `region` and nulls every fact, including
 * `listingId`: a card about a listing that is gone must not name it.
 */
function listingCardView(
    r: { cardKind?: unknown; cardPayloadJson?: unknown },
    book: ListingBook,
): { card: ChannelCardView; body: string } | null {
    if (r.cardKind == null || String(r.cardKind) !== 'LISTING') return null;
    const stored = (r.cardPayloadJson ?? null) as Record<string, unknown> | null;
    const region = typeof stored?.region === 'string' ? stored.region : null;
    const id = listingIdOfCard(r);
    const live = id ? book.live.get(id) : undefined;
    if (!id || !live) {
        return {
            card: {
                kind: 'LISTING',
                payload: {
                    region,
                    listingId: null,
                    commodity: null,
                    side: null,
                    quantityTonnes: null,
                    pricePerTonne: null,
                    priceCurrency: null,
                },
                unavailable: true,
            },
            body: book.unavailableBody,
        };
    }
    return {
        card: {
            kind: 'LISTING',
            payload: {
                region,
                listingId: id,
                commodity: live.facts.commodity,
                side: live.side,
                quantityTonnes: live.facts.quantityTonnes,
                pricePerTonne: live.facts.pricePerTonne,
                priceCurrency: live.facts.priceCurrency,
            },
            unavailable: false,
        },
        body: live.body,
    };
}

/**
 * The ONE place a `ChannelPost` row becomes a `ChannelPostView`.
 *
 * Shared by the feed and by `readPostReplies` deliberately. The collapse of
 * three removal columns into `deleted` plus an EMPTY body is a disclosure
 * rule, not a formatting one: #2961 added the second read path, and a second
 * spelling of this mapping is how one of them comes to serve the text of a
 * post the other hides. P9.3d's auto-hide sets `autoHiddenAt` on any post
 * including a reply, so a thread read that forgot the collapse would hand
 * back content the moderation path had taken down.
 *
 * That is the #1664 class — two spellings of one rule, where the divergence
 * is a disclosure rather than a wrong sentence.
 */
function toPostView(
    r: {
        id: string;
        authorUserId: string;
        authorTenantId: string | null;
        body: string | null;
        kind: unknown;
        createdAt: Date;
        deletedAt: Date | null;
        removedByModerationAt: Date | null;
        autoHiddenAt: Date | null;
        resolvedAt: Date | null;
        attachmentKey?: string | null;
        attachmentMime?: string | null;
        attachmentBytes?: number | null;
        attachmentDurationMs?: number | null;
        // OPTIONAL, like the attachment fields above, so a caller selecting a
        // narrower shape still typechecks — which is exactly the hazard
        // `POST_VIEW_SELECT` exists to remove. A hand-written select that
        // omitted these would compile and yield `card: null` for every card;
        // the constant is what makes that unrepresentable, and this type
        // deliberately does not pretend to be the second line of defence.
        cardKind?: unknown;
        cardPayloadJson?: unknown;
        _count: { replies: number; reactions: number };
    },
    authors: ViewBook,
): ChannelPostView {
    const hidden =
        r.deletedAt != null
        || r.removedByModerationAt != null
        || r.autoHiddenAt != null;
    const listingCard = hidden ? null : listingCardView(r, authors.listings);
    return {
        id: r.id,
        authorUserId: r.authorUserId,
        // `?? ''` is the P9.6 view boundary: the column is nullable because a
        // photograph or a voice note alone is a complete post, and no client
        // needed to learn a third state to read one.
        // A LISTING card NEVER serves its stored body — rows written before
        // 2026-12-21 carry the seller's description there. See `listingCardView`.
        body: hidden ? '' : (listingCard?.body ?? r.body ?? ''),
        kind: String(r.kind),
        createdAt: r.createdAt,
        deleted: hidden,
        /*
         * HIDDEN POSTS CARRY NO ATTACHMENT in the view, for the reason the
         * body is blanked: a removed post must not advertise what it held.
         * Serving is refused independently — `readChannelAttachment` checks
         * the same three columns — so this is the second of two layers rather
         * than the only one.
         */
        attachment:
            hidden || r.attachmentKey == null || r.attachmentMime == null
                ? null
                : {
                      mime: r.attachmentMime,
                      bytes: r.attachmentBytes ?? 0,
                      durationMs: r.attachmentDurationMs ?? null,
                  },
        resolvedAt: r.resolvedAt,
        /*
         * A HIDDEN CARD CARRIES NO PAYLOAD, which is the same collapse as the
         * blanked body and the suppressed attachment — a card taken down by
         * moderation must not serve its headline through a different field.
         *
         * Part of this one function on purpose: three fields now withhold
         * content for one state, and a reader sees one rule rather than three
         * that can drift apart.
         */
        card: hidden || r.cardKind == null ? null : (listingCard?.card ?? {
            kind: String(r.cardKind),
            payload: (r.cardPayloadJson ?? null) as Record<string, unknown> | null,
            unavailable: false,
        }),
        replyCount: r._count.replies,
        helpful: hidden
            ? { count: 0, mine: false }
            : { count: r._count.reactions, mine: authors.helpful.has(r.id) },
        // Suppressed on a hidden post — see the field's docblock. Written as
        // part of the SAME collapse as the empty body, so the two cannot
        // drift: a reader of this function sees one rule for one state.
        author: hidden
            ? null
            : {
                  displayName: authors.names.get(r.authorUserId) ?? null,
                  farmName: r.authorTenantId
                      ? authors.farms.get(r.authorTenantId) ?? null
                      : null,
                  // #3043 — INSIDE this object on purpose, so it is suppressed
                  // by the same collapse as the body and the name. A handle
                  // hung outside it would let a client offer «Пиши» above
                  // content nobody can read, which is the attribution the
                  // collapse exists to prevent.
                  //
                  // Null unless the author's farm has a PUBLISHED page. It is
                  // the handle of the farm they posted AS, not an address for
                  // the author: a DM to a farm reaches that farm's active
                  // owner (P8.2, owner ruling 2026-11-06), who may be somebody
                  // else.
                  farmHandle: r.authorTenantId
                      ? authors.handles.get(r.authorTenantId) ?? null
                      : null,
              },
    };
}

/**
 * A page of a channel's feed, newest first.
 *
 * Readable by a NON-MEMBER, like the directory. The keyset is
 * `(createdAt, id)`, matching the `[channelId, createdAt]` index.
 *
 * A removed, auto-hidden or author-deleted post comes back with an EMPTY body
 * and `deleted: true` rather than being omitted, so a reply above it does not
 * dangle — the DM precedent, where `deleteDirectMessage` writes `''` and keeps
 * the row.
 */
/** One thing that happened to the caller, with why it concerns them. */
export interface ActivityItem {
    readonly post: ChannelPostView;
    readonly channelId: string;
    readonly channelNameBg: string;
    readonly channelNameEn: string;
    /**
     * A DESCRIPTOR, never a sentence. P9.7's rule, and the same correction
     * `DueItem.reason` took: the item is produced here and the reader's
     * language is chosen later, so a composed phrase would pick one now.
     */
    readonly reason: 'mention' | 'reply';
    /** Set when the item is a reply, so the client can open the thread. */
    readonly parentPostId: string | null;
}

/**
 * «За Вас» — what happened to the caller across every channel (P9.7, #2941).
 *
 * ## ONE query, not a merge
 *
 * Both halves are `ChannelPost` rows: a mention is a post that names me, a
 * reply is a post whose parent is mine. So this is a single `OR` over one
 * table with one `ORDER BY`, and NOT the two-source merge `listInbox` needs —
 * that function merges because a direct message and an exchange thread live in
 * different tables, and it pays for it with a hand-written total order and a
 * cursor that both sides must agree on.
 *
 * Avoiding the merge avoids its whole failure mode: two sources with equal
 * `createdAt` can skip or repeat a row across a page boundary, which is why
 * the inbox keys on `(at, id)`. Here the ordering is the table's own.
 *
 * ## The DISCRIMINATOR comes back from the same query
 *
 * `mentions: { where: { userId } }` is selected, so "is this a mention or a
 * reply" is answered by the row rather than by a second read — and a post that
 * BOTH mentions me and replies to mine reports `mention`, which is the more
 * specific description of what happened. That precedence matches
 * `reachableTargets`, deliberately: the notification and this surface must not
 * disagree about what an event was.
 *
 * ## My own posts are excluded, and that is the `authorUserId` clause
 *
 * Replying to yourself, or mentioning yourself, is not something that happened
 * TO you. `reachableTargets` deletes the author from its target set for the
 * same reason, and a surface that disagreed would show a person their own
 * activity as if somebody else had done it.
 *
 * ## People I blocked are left out; people who blocked ME are not
 *
 * This list used to show both, because the feed did too, and two reads of one
 * row must not disagree. The feed, the replies and the search have since left
 * out the people the reader blocked, and the block dialog promises it
 * («Публикациите му в каналите вече няма да се показват за Вас»), so this read
 * follows them. Somebody who blocked ME still appears: their post is readable
 * in the feed, and hiding it here would only tell me about the block.
 */
/**
 * The keyset `before` clause, shared by every paged channel read.
 *
 * ## Why a tuple and not `createdAt < before`
 *
 * `createdAt` is `timestamp(3)` and Postgres `now()` is TRANSACTION-STABLE, so
 * every row written by one statement in one transaction carries an identical
 * timestamp — P9.4's card generator inserts up to ten cards with a single
 * `createMany`. With `ORDER BY createdAt DESC, id DESC` and a cursor on
 * `createdAt` alone, `lt` excludes EVERY row tied with the boundary, so a page
 * boundary inside such a group silently drops the rest of it. Measured: five
 * tied rows, paged two at a time, returned two.
 *
 * Found by the agrent-ios session asking whether `before` was strict `<` —
 * which it was, and which was the bug.
 *
 * ## `beforeId` is OPTIONAL, and absent means the old lossy behaviour
 *
 * Deliberately not required: callers already in the wild send `before` alone,
 * and rejecting them would turn a silent row loss into an outage. Absent, this
 * is exactly what it was before; present, ties are broken by the same second
 * key the ordering uses. Every caller in this repo passes both.
 *
 * ONE helper rather than three copies, because three spellings of a cursor is
 * how two of them come to disagree about a boundary — and a paging bug is
 * invisible in exactly the way this one was.
 */
function beforeClause(before?: Date, beforeId?: string) {
    if (!before) return [];
    if (!beforeId) return [{ createdAt: { lt: before } }];
    return [{
        OR: [
            { createdAt: { lt: before } },
            { createdAt: before, id: { lt: beforeId } },
        ],
    }];
}

export { CHANNEL_SEARCH_MAX_LENGTH, CHANNEL_SEARCH_MIN_LENGTH };

/** Which channels a search covers. */
export type ChannelSearchScope = 'joined' | 'all';

/** One hit, with the channel it is in. */
export interface ChannelSearchHit {
    readonly post: ChannelPostView;
    readonly channelId: string;
    readonly channelNameBg: string;
    readonly channelNameEn: string;
}

/**
 * Search channel posts (P9.7, #2941).
 *
 * ## HIDDEN POSTS ARE EXCLUDED IN THE `where`, and this is a real disclosure
 *
 * The three removal columns empty the body at READ time, in `toPostView` — the
 * column still holds the text. So a search over `body` would MATCH a removed
 * post and hand back a row with an empty body, which tells the searcher that a
 * post containing their needle exists; a few more queries narrow down what it
 * said. Search would become a disclosure channel for exactly the content
 * moderation took down.
 *
 * `deletedAt`, `removedByModerationAt` and `autoHiddenAt` are therefore all
 * `null` HERE and not collapsed afterwards. This is the one read in this file
 * where the collapse is not sufficient, because the collapse hides the text
 * and search leaks the EXISTENCE.
 *
 * ## NO RELEVANCE SCORE — ordered by recency
 *
 * #2868 deleted `CONTENT_DEMOTED` because there is no ranking in this product
 * to demote within. A relevance score would introduce the first one, and
 * re-open that question rather than settle it — so this is `contains` with
 * `ORDER BY createdAt DESC`: a filter, not a judgement. Postgres full-text
 * with `ts_rank` is the thing deliberately not reached for yet.
 *
 * ## MEMBERSHIP IS RELEVANCE HERE, NOT SECURITY
 *
 * #2941 asked for membership filtering because searching every channel would
 * "leak their existence". Measured, there is nothing to leak:
 * `channel_post_select` admits any authenticated caller, `Channel` has no
 * visibility column, and P9.1 states there is no private channel in this
 * design — that phase put the gate on POSTING, because nobody joins a channel
 * they cannot look into first.
 *
 * So `scope` defaults to `joined` for RELEVANCE — a farmer in three channels
 * does not want every channel's noise — and `all` stays available because the
 * data is public either way (owner ruling 2026-11-15). Stating which it is
 * matters: a `where` clause justified by a false premise is one a later reader
 * will not dare to change.
 *
 * ## Why `ChannelPost.body` is plaintext, cashed in here
 *
 * P9.1 made that call BECAUSE of search, and this is the phase that spends it.
 * `DirectMessage.body` and `ExchangeMessage.body` are encrypted because a
 * two-party row under either party's DEK is unreadable by the other; a channel
 * has no second party to lock out, and an encrypted column cannot be searched
 * without a second plaintext copy that would become the real store with
 * nothing guarding it.
 */
export async function searchChannelPosts(
    ctx: UserContext,
    opts: {
        q: string;
        scope?: ChannelSearchScope;
        limit?: number;
        before?: Date;
        /** The previous page's OLDEST id — breaks a `createdAt` tie. */
        beforeId?: string;
    },
): Promise<{ hits: ChannelSearchHit[]; hasMore: boolean; scope: ChannelSearchScope }> {
    const q = opts.q.trim();
    if (q.length < CHANNEL_SEARCH_MIN_LENGTH) {
        throw codedBadRequest(
            'SEARCH_TOO_SHORT',
            `Search for at least ${CHANNEL_SEARCH_MIN_LENGTH} characters.`,
        );
    }
    if (q.length > CHANNEL_SEARCH_MAX_LENGTH) {
        throw codedBadRequest(
            'SEARCH_TOO_LONG',
            `Search for at most ${CHANNEL_SEARCH_MAX_LENGTH} characters.`,
        );
    }
    const scope: ChannelSearchScope = opts.scope ?? 'joined';
    const limit = Math.min(
        Math.max(opts.limit ?? CHANNEL_FEED_PAGE_SIZE, 1),
        CHANNEL_FEED_MAX_PAGE_SIZE,
    );

    const inner = await runInUserContext(ctx, async (tx) => {
        const hidden = await blockedByMe(tx, ctx.userId);
        const rows = await tx.channelPost.findMany({
            where: {
                AND: [
                    ...beforeClause(opts.before, opts.beforeId),
                    // People I blocked: their posts are not found either.
                    ...(hidden.length > 0 ? [{ authorUserId: { notIn: hidden } }] : []),
                    // The needle. `mode: 'insensitive'` so «ПШЕНИЦА» finds
                    // «пшеница» — Bulgarian is the product's language and a
                    // case-sensitive search would be useless in it.
                    { body: { contains: q, mode: 'insensitive' as const } },
                    // LISTING cards are NOT searchable by their stored body
                    // (owner ruling 2026-12-21). Rows written before that day
                    // carry the seller's description, and the read path never
                    // serves it — a match here would let a search find, by its
                    // seller's own words, a listing that has since been
                    // withdrawn, removed or frozen for deletion. The live
                    // state cannot be joined in this `where` either:
                    // `ExchangeListing` is tenant-scoped and invisible in a
                    // user context. A live offer is found on the exchange.
                    // `cardKind` is NULL on a post somebody wrote, and SQL's
                    // `<>` is NULL there, so both arms are needed.
                    { OR: [{ cardKind: null }, { cardKind: { not: 'LISTING' as const } }] },
                    // HIDDEN POSTS, excluded here rather than collapsed after.
                    // See the docblock: the collapse hides the text and a
                    // search leaks the existence.
                    { deletedAt: null },
                    { removedByModerationAt: null },
                    { autoHiddenAt: null },
                    ...(scope === 'joined'
                        ? [{ channel: { memberships: { some: { userId: ctx.userId } } } }]
                        : []),
                ],
            },
            // RECENCY, not relevance — see the docblock.
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            select: {
                ...POST_VIEW_SELECT,
                channel: { select: { id: true, nameBg: true, nameEn: true } },
            },
        });

        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        const authors = await resolveAuthors(tx, ctx.userId, page);
        return { page, authors, hasMore };
    });

    const authors = await completeBook(inner.authors, inner.page);

    return {
        hits: inner.page.map((r) => ({
            post: toPostView(r, authors),
            channelId: r.channel.id,
            channelNameBg: r.channel.nameBg,
            channelNameEn: r.channel.nameEn,
        })),
        hasMore: inner.hasMore,
        // ECHOED, so a client rendering «търсене във всички канали» knows
        // which question was answered rather than which one it asked.
        scope,
    };
}

export async function readMyActivity(
    ctx: UserContext,
    opts?: { limit?: number; before?: Date; beforeId?: string },
): Promise<{ items: ActivityItem[]; hasMore: boolean }> {
    const limit = Math.min(
        Math.max(opts?.limit ?? CHANNEL_FEED_PAGE_SIZE, 1),
        CHANNEL_FEED_MAX_PAGE_SIZE,
    );

    const inner = await runInUserContext(ctx, async (tx) => {
        const hidden = await blockedByMe(tx, ctx.userId);
        const rows = await tx.channelPost.findMany({
            where: {
                // `AND`, never sibling keys: the cursor clause and the
                // `OR` below would otherwise be two `OR`/`createdAt` keys in
                // one object literal, and the later one SILENTLY REPLACES the
                // former. P8.5 shipped that once — every page returned page
                // one.
                AND: [
                    ...beforeClause(opts?.before, opts?.beforeId),
                    // Never my own act — see the docblock.
                    { authorUserId: { notIn: [ctx.userId, ...hidden] } },
                    {
                        OR: [
                            { mentions: { some: { userId: ctx.userId } } },
                            { parentPost: { authorUserId: ctx.userId } },
                        ],
                    },
                ],
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            // `limit + 1` is the hasMore probe, so NOTHING may be filtered
            // after this query: a post-filter would shrink the page and make
            // `hasMore` wrong.
            take: limit + 1,
            select: {
                ...POST_VIEW_SELECT,
                // The discriminator, from this same row.
                mentions: { where: { userId: ctx.userId }, select: { id: true } },
                channel: { select: { id: true, nameBg: true, nameEn: true } },
            },
        });

        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        const authors = await resolveAuthors(tx, ctx.userId, page);
        return { page, authors, hasMore };
    });

    const authors = await completeBook(inner.authors, inner.page);

    return {
        items: inner.page.map((r) => ({
            post: toPostView(r, authors),
            channelId: r.channel.id,
            channelNameBg: r.channel.nameBg,
            channelNameEn: r.channel.nameEn,
            // MENTION WINS over reply — the more specific description, and the
            // same precedence `reachableTargets` applies.
            reason: r.mentions.length > 0 ? ('mention' as const) : ('reply' as const),
            parentPostId: r.parentPostId,
        })),
        hasMore: inner.hasMore,
    };
}

/** How far back «активна» reaches for the home block's top threads (P10.4). */
export const TOP_THREADS_WINDOW_DAYS = 7;
/** How many threads the home block shows. A glance, not a feed. */
export const TOP_THREADS_LIMIT = 3;

export interface TopThreadItem {
    readonly post: ChannelPostView;
    readonly channelId: string;
    readonly channelNameBg: string;
    readonly channelNameEn: string;
}

/**
 * The home block's «активни теми» (P10.4, owner ruling 2026-12-21): the
 * busiest threads in channels the caller has ALREADY JOINED.
 *
 * A READ over the caller's own memberships and nothing else. It never
 * suggests a channel and never joins one — P9.2's rule
 * (`channels-are-never-auto-joined`): a person who joined nothing gets an
 * empty list, not a recommendation.
 *
 * - **Joined** is a `ChannelMembership` row of the caller's that is NOT
 *   banned, in a channel that is not archived. Under `runInUserContext` the
 *   membership policy admits the caller's OWN row only, which is exactly the
 *   row this asks about, so the policy and the question agree.
 * - **Active** is a top-level post with at least one reply written in the
 *   last `TOP_THREADS_WINDOW_DAYS` days; the busiest by reply count comes
 *   first, newest as the tie-break.
 * - **Visible only.** A post the author retracted, a moderator removed or the
 *   threshold hid is left out rather than collapsed: the feed keeps a hidden
 *   parent so its replies have context, but a home block that promoted a
 *   hidden post as a "top thread" would advertise it. Cards are out too — a
 *   machine-written card is not a conversation.
 * - People the caller blocked are left out IN the query, the feed's rule.
 */
export async function readTopThreads(
    ctx: UserContext,
    opts?: { now?: Date; limit?: number },
): Promise<TopThreadItem[]> {
    const now = opts?.now ?? new Date();
    const since = new Date(now.getTime() - TOP_THREADS_WINDOW_DAYS * 86_400_000);
    const limit = Math.min(Math.max(opts?.limit ?? TOP_THREADS_LIMIT, 1), 10);

    const inner = await runInUserContext(ctx, async (tx) => {
        const hidden = await blockedByMe(tx, ctx.userId);
        const rows = await tx.channelPost.findMany({
            where: {
                parentPostId: null,
                kind: { not: 'CARD' },
                deletedAt: null,
                removedByModerationAt: null,
                autoHiddenAt: null,
                ...(hidden.length > 0 ? { authorUserId: { notIn: hidden } } : {}),
                channel: {
                    archivedAt: null,
                    memberships: { some: { userId: ctx.userId, bannedAt: null } },
                },
                replies: {
                    some: {
                        createdAt: { gte: since },
                        deletedAt: null,
                        removedByModerationAt: null,
                        autoHiddenAt: null,
                    },
                },
            },
            orderBy: [{ replies: { _count: 'desc' } }, { createdAt: 'desc' }, { id: 'desc' }],
            take: limit,
            select: {
                ...POST_VIEW_SELECT,
                channel: { select: { id: true, nameBg: true, nameEn: true } },
            },
        });
        const authors = await resolveAuthors(tx, ctx.userId, rows);
        return { rows, authors };
    });

    const authors = await completeBook(inner.authors, inner.rows);
    return inner.rows.map((r) => ({
        post: toPostView(r, authors),
        channelId: r.channel.id,
        channelNameBg: r.channel.nameBg,
        channelNameEn: r.channel.nameEn,
    }));
}

export async function readChannelFeed(
    ctx: UserContext,
    channelId: string,
    opts?: { limit?: number; before?: Date; beforeId?: string },
): Promise<{ posts: ChannelPostView[]; hasMore: boolean }> {
    const limit = Math.min(
        Math.max(opts?.limit ?? CHANNEL_FEED_PAGE_SIZE, 1),
        CHANNEL_FEED_MAX_PAGE_SIZE,
    );
    const inner = await runInUserContext(ctx, async (tx) => {
        const channel = await tx.channel.findUnique({
            where: { id: channelId },
            select: { id: true },
        });
        if (!channel) {
            throw codedNotFound('CHANNEL_NOT_FOUND', 'That channel does not exist.');
        }
        // People I blocked are left out IN the query, never after it — the
        // `limit + 1` probe below would otherwise miscount (P8.5).
        const hidden = await blockedByMe(tx, ctx.userId);
        const rows = await tx.channelPost.findMany({
            where: {
                channelId,
                parentPostId: null,
                AND: beforeClause(opts?.before, opts?.beforeId),
                ...(hidden.length > 0 ? { authorUserId: { notIn: hidden } } : {}),
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            // `limit + 1` is the hasMore probe. Nothing is filtered AFTER this
            // query for that reason — a post-filter would shrink the page and
            // make `hasMore` wrong, which P8.5 shipped once and corrected.
            take: limit + 1,
            select: POST_VIEW_SELECT,
        });
        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        // Resolved for the PAGE, after the slice — the extra `limit + 1` row
        // is a hasMore probe that is never rendered, so looking its author up
        // would be one wasted id per page.
        const authors = await resolveAuthors(tx, ctx.userId, page);
        // The rows and the names come out; the HANDLES are resolved after the
        // transaction closes — see `resolveFarmHandles`. Mapping inside here
        // would need that privileged read while this connection is held.
        return { page, authors, hasMore };
    });

    const authors = await completeBook(inner.authors, inner.page);
    return { posts: inner.page.map((r) => toPostView(r, authors)), hasMore: inner.hasMore };
}

/**
 * Refuse a post that is inside the channel's slow-mode window.
 *
 * ONE definition, because P9.3b added a second caller: a reply IS a post, and
 * a throttle that applied to posting and not to replying would be worked
 * around by replying to anything. Two copies of this rule is how one of them
 * comes to differ.
 *
 * It CANNOT live in SQL — it compares against other rows of `ChannelPost`,
 * which is the shape a policy on that table may not query (P8.1's recursion
 * rule). So it is a usecase check, and therefore a THROTTLE rather than an
 * access control: two concurrent posts can both pass it. That race is fine for
 * a rate limit and would not be for an access rule, which is why the access
 * rules are in `channel_post_insert`'s WITH CHECK and this is not.
 *
 * It USED to race (two concurrent posts could both pass); an advisory lock
 * now serialises the check-then-insert per (channel, author) — see below.
 */
async function assertNotSlowed(
    tx: Parameters<Parameters<typeof runInUserContext>[1]>[0],
    channelId: string,
    userId: string,
    slowModeSeconds: number,
): Promise<void> {
    if (slowModeSeconds <= 0) return;
    // SERIALISE per (channel, author) before the read. Without it two
    // concurrent posts both read "no recent post" and both insert — measured
    // in `p11-9-channel-bans-rls`. The lock is transaction-scoped, so it is
    // released at COMMIT, after the insert this check guards; the second
    // transaction then reads the first one's committed row (READ COMMITTED
    // takes a fresh snapshot per statement) and is refused. Only a slowed
    // channel pays for it, and the key is one person in one channel, so
    // nobody else ever waits on it.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`channel-slow:${channelId}:${userId}`}))`;
    const since = new Date(Date.now() - slowModeSeconds * 1000);
    const recent = await tx.channelPost.findFirst({
        where: { channelId, authorUserId: userId, createdAt: { gt: since } },
        orderBy: { createdAt: 'desc' },
        select: { createdAt: true },
    });
    if (!recent) return;

    const waitSeconds = Math.max(
        1,
        Math.ceil(
            (recent.createdAt.getTime() + slowModeSeconds * 1000 - Date.now()) / 1000,
        ),
    );
    // The wait is in the DETAILS rather than interpolated into the message:
    // the message is displayed copy, and a number built at the throw site
    // would be English prose on a Bulgarian screen —
    // `no-server-authored-user-copy`'s rule.
    throw codedBadRequest(
        'CHANNEL_SLOW_MODE',
        'That channel is in slow mode.',
        { waitSeconds, slowModeSeconds },
    );
}

/**
 * Post to a channel.
 *
 * Runs in USER context, so the three access rules are enforced by
 * `channel_post_insert`'s WITH CHECK rather than by this function — see the
 * header. What this function adds is slow mode, which cannot live in SQL.
 */
/**
 * The posting gate — membership, ban, slow mode — in ONE place.
 *
 * Extracted by P9.6 (#2940), because `channel-media.ts` posts too and a second
 * spelling of "may this person post here" is the #1664 class: that defect was
 * one rule written twice, keyed on two different session variables, and the
 * divergence was a silently unenforced block rather than a wrong sentence.
 *
 * It takes the open `tx` so the reads happen in the caller's transaction and
 * session context — a privileged read here would take a second pool connection
 * while the first is held, which is #1191's P0.8 deadlock.
 *
 * This check is for the MESSAGE, not the security. `channel_post_insert`'s
 * WITH CHECK refuses a forged author, a non-member and a banned member in the
 * DATABASE, so the rules hold even if every caller of this forgets it; what
 * the function buys is a code a client can act on instead of a 500.
 */
export async function assertMayPost(
    tx: PrismaTx,
    channelId: string,
    userId: string,
    slowModeSeconds: number,
): Promise<void> {
    const membership = await tx.channelMembership.findUnique({
        where: { channelId_userId: { channelId, userId } },
        select: { bannedAt: true },
    });
    if (!membership) {
        throw codedForbidden('CHANNEL_NOT_A_MEMBER', 'Join the channel before posting in it.');
    }
    if (membership.bannedAt != null) {
        throw codedForbidden('CHANNEL_BANNED', 'You can no longer post in that channel.');
    }
    await assertNotSlowed(tx, channelId, userId, slowModeSeconds);
}

/**
 * A page of ONE post's replies, OLDEST first (#2961).
 *
 * ## It is a different order from the feed, and that is the design
 *
 * A feed is read newest-first because the reader wants what is new. A thread
 * is read oldest-first because it is a conversation and the answers only make
 * sense in the order they were given. So the keyset runs FORWARD — `after`,
 * not `before` — and the two read paths deliberately do not share a direction.
 *
 * ## Readable by a NON-MEMBER, exactly as the feed is
 *
 * `channel_post_select` admits any authenticated caller, so a reply is already
 * readable at the database and a narrower API rule here would be a second,
 * disagreeing answer to one question — while a wider one is not available.
 * There is no private channel in this design (P9.1); adding one means a
 * visibility column and a second SELECT arm, and this function would then
 * inherit it rather than needing its own rule.
 *
 * ## The parent must exist; a MODERATED parent serves no thread
 *
 * The parent must EXIST — otherwise the id is unverifiable and the answer
 * would be an empty page, which reads as "no replies" rather than "no such
 * post".
 *
 * A parent the AUTHOR retracted still serves its replies: they are other
 * people's words, and the author's own retraction should not take them down.
 *
 * A parent REMOVED by a moderator or AUTO-HIDDEN by the report threshold does
 * not (owner ruling 2026-12-21, reversing #2961's choice). A thread under a
 * removed post is where the removed content gets quoted and answered, so it is
 * part of what the decision took down. The answer is an EMPTY page with
 * `parentHidden: true` — never a 404, because the feed still shows the parent
 * as `deleted: true` and a 404 would contradict it, and never a silent empty
 * page, because that reads as "nobody answered". `parentHidden` is additive
 * and optional, so a client that does not know it sees an empty thread.
 * `replyToPost` refuses a new reply under such a parent for the same reason.
 *
 * ## No composite index, and the condition that would change that
 *
 * The query filters `parentPostId` and sorts `(createdAt, id)` within it, and
 * `@@index([parentPostId])` serves the filter. A thread is ONE level deep
 * (`replyToPost` refuses a reply to a reply), so the sorted set is small and
 * the sort is cheap. `@@index([parentPostId, createdAt])` would make the
 * single-column index a redundant prefix and cost a write on every post for a
 * gain nothing measures yet. Revisit if a real thread ever grows past a few
 * hundred replies.
 */
/**
 * ONE post, for the permalink — #3030.
 *
 * ## Why this did not already exist
 *
 * #3030 says "the read path is built; this is a page over it", and measured
 * that is not quite true. `readPostReplies` reads the parent only to VALIDATE
 * it — that it exists and is not itself a reply — and returns the replies
 * alone. The feed returns top-level posts for a CHANNEL. So nothing returned a
 * single post by id, and a permalink is exactly a single post by id.
 *
 * ## It is the same mapper, deliberately
 *
 * `toPostView` collapses the three removal columns into `deleted` and nulls
 * the author with the body. A permalink reading rows directly would be a
 * THIRD spelling of that collapse, and #2961 drifted with two — a thread read
 * that served text the feed hid. So this goes through the same function, which
 * means a removed post at a permalink answers the same shape it answers in the
 * feed: present, empty, attributed to nobody, with its timestamp.
 *
 * **That is the behaviour rather than an oversight.** A permalink to a removed
 * post must not 404: the link may be in somebody's push notification from
 * before the removal, and a 404 would read as "that never existed" rather than
 * "that is gone". The row's existence is not the secret — its content is.
 *
 * ## A REPLY is readable by its own id
 *
 * Unlike `readPostReplies`, which refuses a reply as a parent because a thread
 * is one level deep (P9.3b). A permalink to a reply is a legitimate thing to
 * hold — the push for a reply names the reply — so this returns it, and the
 * page shows its parent for context by following `parentPostId`.
 *
 * ## The handle resolution sits outside the transaction
 *
 * For `resolveFarmHandles`' two reasons: `FarmBrand` is tenant-scoped and
 * invisible in a user context, and a privileged read inside an open
 * transaction takes a second pool connection (#1191).
 */
export async function readPost(
    ctx: UserContext,
    postId: string,
): Promise<{ post: ChannelPostView; channelId: string; parentPostId: string | null }> {
    const inner = await runInUserContext(ctx, async (tx) => {
        const row = await tx.channelPost.findUnique({
            where: { id: postId },
            select: POST_VIEW_SELECT,
        });
        // `channel_post_select` admits any authenticated caller, so a null here
        // is a genuinely absent row rather than a policy refusal — which is
        // why this is a 404 and not a 403.
        if (!row) {
            throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
        }
        const authors = await resolveAuthors(tx, ctx.userId, [row]);
        return { row, authors };
    });

    const authors = await completeBook(inner.authors, [inner.row]);
    return {
        post: toPostView(inner.row, authors),
        channelId: inner.row.channelId,
        parentPostId: inner.row.parentPostId,
    };
}

export async function readPostReplies(
    ctx: UserContext,
    postId: string,
    /**
     * `afterId` breaks a `createdAt` tie (#3193): the previous page's NEWEST
     * id. Optional, so a caller sending `after` alone keeps working — with the
     * old behaviour of dropping rows tied at the boundary.
     */
    opts?: { limit?: number; after?: Date; afterId?: string },
): Promise<{ replies: ChannelPostView[]; hasMore: boolean; parentHidden?: true }> {
    const limit = Math.min(
        Math.max(opts?.limit ?? CHANNEL_FEED_PAGE_SIZE, 1),
        CHANNEL_FEED_MAX_PAGE_SIZE,
    );
    const inner = await runInUserContext(ctx, async (tx) => {
        const parent = await tx.channelPost.findUnique({
            where: { id: postId },
            select: {
                id: true, parentPostId: true,
                removedByModerationAt: true, autoHiddenAt: true,
            },
        });
        if (!parent) {
            throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
        }
        // A reply has no replies of its own, so asking for a reply's thread is
        // a caller error rather than an empty page. Answered as the PARENT's
        // id being wrong, not as "no replies", because the two are different
        // facts and only one of them is fixable by the caller.
        if (parent.parentPostId != null) {
            throw codedBadRequest(
                'CHANNEL_POST_IS_A_REPLY',
                'That post is itself a reply, and a thread is only one level deep.',
            );
        }
        if (parent.removedByModerationAt != null || parent.autoHiddenAt != null) {
            return { page: [], authors: null, hasMore: false, parentHidden: true as const };
        }
        const hidden = await blockedByMe(tx, ctx.userId);
        const rows = await tx.channelPost.findMany({
            where: {
                parentPostId: postId,
                // People I blocked, in the query for the hasMore probe's sake.
                ...(hidden.length > 0 ? { authorUserId: { notIn: hidden } } : {}),
                // (createdAt, id) keyset, matching the order below. AND, never
                // a sibling `OR` key — P8.5 records that a second `OR` in the
                // same object silently replaces the first.
                ...(opts?.after
                    ? opts.afterId
                        ? {
                            AND: [{
                                OR: [
                                    { createdAt: { gt: opts.after } },
                                    { createdAt: opts.after, id: { gt: opts.afterId } },
                                ],
                            }],
                        }
                        : { createdAt: { gt: opts.after } }
                    : {}),
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            // The `hasMore` probe, and NOTHING is filtered after this query —
            // a post-filter would shrink the page and make `hasMore` wrong,
            // which P8.5 shipped once and corrected.
            take: limit + 1,
            // `_count.replies` is always 0 here — a thread is one level deep —
            // and comes along because the shape is shared. That is the point:
            // a reply-specific select would be a second shape, which is how
            // the collapse rule drifts (#2961).
            select: POST_VIEW_SELECT,
        });
        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        const authors = await resolveAuthors(tx, ctx.userId, page);
        return { page, authors, hasMore, parentHidden: false as const };
    });
    if (inner.parentHidden || inner.authors === null) {
        return { replies: [], hasMore: false, parentHidden: true };
    }

    // Outside the transaction, for `resolveFarmHandles`' two reasons: the read
    // is privileged (FarmBrand is tenant-scoped and invisible in a user
    // context) and a privileged read inside an open transaction takes a second
    // pool connection — #1191.
    const authors = await completeBook(inner.authors, inner.page);
    return {
        replies: inner.page.map((r) => toPostView(r, authors)),
        hasMore: inner.hasMore,
    };
}

export async function postToChannel(
    ctx: UserContext,
    channelId: string,
    input: {
        body: string;
        mentionUserIds?: readonly string[];
        /**
         * «Въпрос» when `QUESTION`, else «Публикация» — #2961. `CARD` is NOT
         * accepted: a card is machine-written by P9.4's queue, so taking one
         * from a caller would let a member forge a post that renders as the
         * platform's own data.
         */
        kind?: 'POST' | 'QUESTION';
        /**
         * The farm to post AS, by slug — #2989. Optional; absent records
         * null, which renders as the name alone. See
         * `resolveAuthorTenantId` for why it is supplied rather than read
         * off the path, and why a missing one is never guessed.
         */
        tenantSlug?: string;
        /** The client's key for this post — a retry returns the first (#3195). */
        idempotencyKey?: string;
    },
): Promise<{ postId: string; createdAt: Date; mentionsRecorded: number }> {
    const body = cleanBody(input.body);
    const target = { channelId, parentPostId: null };
    const replay = await replayOf(ctx.userId, input.idempotencyKey, target);
    if (replay) return { postId: replay.id, createdAt: replay.createdAt, mentionsRecorded: 0 };
    // OUTSIDE the transaction — see `resolveMentionable`. Inside it the
    // membership policy hides everybody but the caller.
    const recordable = await resolveMentionable(
        channelId, ctx.userId, input.mentionUserIds ?? [],
    );
    const authorTenantId = await resolveAuthorTenantId(ctx.userId, input.tenantSlug);

    return withReplayOnRace(ctx.userId, input.idempotencyKey, target, () => runInUserContext(ctx, async (tx) => {
        const channel = await tx.channel.findUnique({
            where: { id: channelId },
            select: { id: true, archivedAt: true, slowModeSeconds: true },
        });
        if (!channel) {
            throw codedNotFound('CHANNEL_NOT_FOUND', 'That channel does not exist.');
        }
        if (channel.archivedAt) {
            throw codedBadRequest('CHANNEL_ARCHIVED', 'That channel is closed.');
        }

        // TWO LAYERS, both load-bearing — the tenant-isolation arrangement one
        // domain over.
        //
        // `channel_post_insert`'s WITH CHECK is the GUARANTEE: it refuses a
        // forged author, a non-member and a banned member in the database, so
        // the rules hold even if this function is refactored away. But a policy
        // refusal arrives as a Prisma error and would surface as a 500, which
        // tells a farmer nothing. So the membership is read FIRST and refused
        // with a code the client can act on.
        //
        // This check is therefore for the MESSAGE, not for the security. Remove
        // it and posting is still safe and still refused — just unreadably.
        // `tests/integration/p9-3a-channel-core.test.ts` asserts both layers,
        // and the RLS one by dropping the policy.
        await assertMayPost(tx, channelId, ctx.userId, channel.slowModeSeconds);

        const post = await tx.channelPost.create({
            // `kind` defaults in the DATABASE (`@default(POST)`), so an absent
            // value is not spelled here — writing `kind: input.kind ?? 'POST'`
            // would put a second definition of the default in the app layer.
            data: {
                channelId, authorUserId: ctx.userId, body,
                ...(input.kind ? { kind: input.kind } : {}),
                // Spread rather than written as `?? null`, so an absent farm
                // leaves the column at its own default instead of putting a
                // second definition of it in the app layer — the same reason
                // `kind` is spread directly above.
                ...(authorTenantId ? { authorTenantId } : {}),
                ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            },
            select: { id: true, createdAt: true },
        });
        // In the SAME transaction and the SAME session context. That is why
        // `channel_post_mention_insert` exists at all (P9.3b): the post is
        // inserted as the caller so the WITH CHECK enforces the access rules,
        // and mentions cannot then be written privileged without either
        // splitting the transaction or taking a second pool connection while
        // holding one — #1191's P0.8 deadlock.
        const mentionsRecorded = await recordMentions(tx, post.id, recordable);
        // Queued from INSIDE the callback and drained after COMMIT — see
        // `queueChannelActivityNotify`. No `parentAuthorUserId`: a top-level
        // post notifies the people it MENTIONS and nobody else, because
        // telling every member would make a 2,000-member crop channel
        // reachable by anybody who joined it.
        queueChannelActivityNotify({
            channelId,
            postId: post.id,
            authorUserId: ctx.userId,
            mentionedUserIds: recordable,
            parentAuthorUserId: null,
            occurredAt: post.createdAt,
        });
        return { postId: post.id, createdAt: post.createdAt, mentionsRecorded };
    }), (r) => ({ postId: r.id, createdAt: r.createdAt, mentionsRecorded: 0 }));
}

/**
 * Reply to a post — P9.3b (#2937), and optionally «Също изпрати в канала».
 *
 * ## «Също изпрати в канала» is TWO ROWS, not a flag
 *
 * The feed filters `parentPostId: null`, so one row cannot be both a reply and
 * a top-level post without that filter learning about a flag. Two rows keeps
 * the feed query as it is and makes the thread and the channel copy
 * independently moderatable — which matters, because a moderator removing the
 * channel copy should not silently remove the reply from its thread.
 *
 * Both rows are written in ONE transaction, so a copy cannot outlive a
 * rolled-back reply.
 *
 * ## Mentions are recorded on the REPLY only
 *
 * Recording them on both rows would notify twice for one act. The reply is
 * where the mention was made; the copy exists for visibility.
 *
 * Since #2987 that is a statement about live behaviour rather than an
 * intention — `queueChannelActivityNotify` is called once, for the REPLY, and
 * not again for the channel copy, which is the same rule one level up.
 *
 * ## Threads are ONE level deep
 *
 * A reply to a reply is refused rather than nested. `parentPostId` pointing at
 * a row that itself has a parent would make the feed's "top-level only" filter
 * hide an arbitrarily deep tree, and the P8.3 timeline this will eventually
 * render flattens to a ROW LIST — there is no second indent to render into.
 */
export async function replyToPost(
    ctx: UserContext,
    parentPostId: string,
    input: {
        body: string;
        alsoToChannel?: boolean;
        mentionUserIds?: readonly string[];
        /** The farm to reply AS, by slug — #2989. See `postToChannel`. */
        tenantSlug?: string;
        /** The client's key for this reply — a retry returns the first (#3195). */
        idempotencyKey?: string;
    },
): Promise<{
    postId: string;
    channelCopyPostId: string | null;
    createdAt: Date;
    mentionsRecorded: number;
}> {
    const body = cleanBody(input.body);
    // The channel copy of an earlier send is not looked up: a replay answers
    // with the reply, and «Също изпрати в канала» is not repeated.
    const replayTarget = async (channelId: string) => ({ channelId, parentPostId });

    // The channel is derived from the parent, and the mention resolution has to
    // happen OUTSIDE the transaction (see `resolveMentionable`) — so the
    // parent's channel is read first, privileged. `ChannelPost` is readable by
    // any authenticated caller, so this discloses nothing a user-context read
    // would not; it is outside the transaction purely to avoid holding two
    // connections.
    const parentChannel = await prisma.channelPost.findUnique({
        where: { id: parentPostId },
        select: { channelId: true },
    });
    if (!parentChannel) {
        throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
    }
    const recordable = await resolveMentionable(
        parentChannel.channelId, ctx.userId, input.mentionUserIds ?? [],
    );
    // Resolved once for BOTH rows below: a reply and its «Също изпрати в
    // канала» copy are the same person posting as the same farm, and two
    // calls would be two chances to disagree.
    const authorTenantId = await resolveAuthorTenantId(ctx.userId, input.tenantSlug);

    const target = await replayTarget(parentChannel.channelId);
    const replay = await replayOf(ctx.userId, input.idempotencyKey, target);
    if (replay) {
        return { postId: replay.id, channelCopyPostId: null, createdAt: replay.createdAt, mentionsRecorded: 0 };
    }

    return withReplayOnRace(ctx.userId, input.idempotencyKey, target, () => runInUserContext(ctx, async (tx) => {
        const parent = await tx.channelPost.findUnique({
            where: { id: parentPostId },
            select: {
                id: true, channelId: true, parentPostId: true, deletedAt: true,
                removedByModerationAt: true, autoHiddenAt: true,
                // #2987 — the reply's notify target. Selected here rather than
                // read again afterwards: the row is already being fetched, and
                // a second read would be a second chance to disagree about
                // which post the reply is under.
                authorUserId: true,
            },
        });
        if (!parent) {
            throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
        }
        if (parent.parentPostId != null) {
            throw codedBadRequest(
                'CHANNEL_THREAD_TOO_DEEP',
                'Reply to the original post rather than to a reply.',
            );
        }
        if (
            parent.deletedAt != null
            || parent.removedByModerationAt != null
            || parent.autoHiddenAt != null
        ) {
            // A retracted post has nothing to reply to, and a reply under it
            // would render beneath «изтрито» with no context. A post removed by
            // a moderator or hidden by the threshold is the same to a reader —
            // the feed collapses all three into `deleted` — so it answers the
            // same code: a distinct one would tell the replier WHY the post is
            // gone, which the feed deliberately does not.
            throw codedBadRequest(
                'CHANNEL_POST_DELETED',
                'That post was removed, so it cannot be replied to.',
            );
        }

        const channel = await tx.channel.findUniqueOrThrow({
            where: { id: parent.channelId },
            select: { id: true, archivedAt: true, slowModeSeconds: true },
        });
        if (channel.archivedAt) {
            throw codedBadRequest('CHANNEL_ARCHIVED', 'That channel is closed.');
        }

        const membership = await tx.channelMembership.findUnique({
            where: { channelId_userId: { channelId: channel.id, userId: ctx.userId } },
            select: { bannedAt: true },
        });
        if (!membership) {
            throw codedForbidden(
                'CHANNEL_NOT_A_MEMBER',
                'Join the channel before posting in it.',
            );
        }
        if (membership.bannedAt != null) {
            throw codedForbidden(
                'CHANNEL_BANNED',
                'You can no longer post in that channel.',
            );
        }

        // A reply IS a post, so slow mode applies to it — otherwise the way
        // round a throttle is to reply to anything rather than post.
        await assertNotSlowed(tx, channel.id, ctx.userId, channel.slowModeSeconds);

        const reply = await tx.channelPost.create({
            data: {
                channelId: channel.id,
                authorUserId: ctx.userId,
                body,
                parentPostId: parent.id,
                ...(authorTenantId ? { authorTenantId } : {}),
                ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
            },
            select: { id: true, createdAt: true },
        });

        const mentionsRecorded = await recordMentions(tx, reply.id, recordable);

        // ONE event per person even when a reply also MENTIONS its parent's
        // author — `notifyChannelActivity` unions the two causes into a set.
        // Queued once for the REPLY and not again for «Също изпрати в канала»'s
        // channel copy, which is the same rule that stops the copy re-recording
        // the mentions: one act, one notification.
        queueChannelActivityNotify({
            channelId: channel.id,
            // The REPLY, not the parent — a mention in a reply should open the
            // reply. `alsoToChannel`'s channel copy is deliberately not
            // notified about at all, so there is no second id to choose from.
            postId: reply.id,
            authorUserId: ctx.userId,
            mentionedUserIds: recordable,
            parentAuthorUserId: parent.authorUserId,
            occurredAt: reply.createdAt,
        });

        let channelCopyPostId: string | null = null;
        if (input.alsoToChannel) {
            const copy = await tx.channelPost.create({
                data: {
                    channelId: channel.id, authorUserId: ctx.userId, body,
                    ...(authorTenantId ? { authorTenantId } : {}),
                },
                select: { id: true },
            });
            channelCopyPostId = copy.id;
        }

        return {
            postId: reply.id,
            channelCopyPostId,
            createdAt: reply.createdAt,
            mentionsRecorded,
        };
    }), (r) => ({ postId: r.id, channelCopyPostId: null, createdAt: r.createdAt, mentionsRecorded: 0 }));
}

/**
 * Mark a «Въпрос» as «Решено» — P9.3b (#2937).
 *
 * THE ASKER ONLY. The reversible direction, and it matches how the exchange
 * treats a thread's owner: a moderator can already remove a post, and
 * resolving is not a moderation act.
 *
 * Enforced here rather than in SQL. `channel_post_update`'s WITH CHECK already
 * pins the author, so the author can write `resolvedAt` — but so could they
 * write it on a `POST` that is no question, and a CHECK naming an enum value
 * would need rewriting every time the enum grows.
 */
export async function setQuestionResolved(
    ctx: UserContext,
    postId: string,
    resolved: boolean,
): Promise<{ resolvedAt: Date | null }> {
    return runInUserContext(ctx, async (tx) => {
        const post = await tx.channelPost.findUnique({
            where: { id: postId },
            select: { id: true, kind: true, authorUserId: true },
        });
        if (!post) {
            throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
        }
        if (post.authorUserId !== ctx.userId) {
            // The same not-found a missing post gives would be wrong here: the
            // caller can SEE the post (the feed is public), so pretending it is
            // absent would contradict what they are looking at.
            throw codedForbidden(
                'CHANNEL_NOT_THE_ASKER',
                'Only the person who asked can mark a question answered.',
            );
        }
        if (post.kind !== 'QUESTION') {
            throw codedBadRequest(
                'CHANNEL_NOT_A_QUESTION',
                'Only a question can be marked answered.',
            );
        }

        const updated = await tx.channelPost.update({
            where: { id: postId },
            data: { resolvedAt: resolved ? new Date() : null },
            select: { resolvedAt: true },
        });
        return { resolvedAt: updated.resolvedAt };
    });
}

/**
 * «Полезно» on somebody else's post or answer, given or taken back (#3858).
 *
 * It tells NOBODY: no event, no push, no line in «За Вас». The author sees a
 * number when they look, and nobody can use it to reach a person.
 *
 * Giving it needs what posting needs, less the wait. Taking your own back
 * always works — after leaving, after a ban, on a post that has since gone —
 * for `deleteOwnChannelPost`'s reason. Both are safe to repeat: the unique index on
 * (post, person, emoji) keeps it at one.
 */
export async function setHelpful(
    ctx: UserContext,
    postId: string,
    helpful: boolean,
): Promise<{ count: number; mine: boolean }> {
    return runInUserContext(ctx, async (tx) => {
        const post = await tx.channelPost.findUnique({
            where: { id: postId },
            select: {
                authorUserId: true, channelId: true, deletedAt: true,
                removedByModerationAt: true, autoHiddenAt: true,
                channel: { select: { archivedAt: true } },
            },
        });
        if (!post) throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
        const gone = post.deletedAt ?? post.removedByModerationAt ?? post.autoHiddenAt;

        if (helpful) {
            if (gone) throw codedBadRequest('CHANNEL_POST_DELETED', 'That post was removed.');
            if (post.authorUserId === ctx.userId) {
                throw codedBadRequest('CHANNEL_OWN_POST_HELPFUL', 'You cannot mark your own post as useful.');
            }
            if (post.channel.archivedAt) {
                throw codedBadRequest('CHANNEL_ARCHIVED', 'That channel is closed.');
            }
            await assertMayPost(tx, post.channelId, ctx.userId, 0);
            await tx.channelPostReaction.createMany({
                data: [{ postId, userId: ctx.userId, emoji: HELPFUL_EMOJI }],
                skipDuplicates: true,
            });
        } else {
            await tx.channelPostReaction.deleteMany({
                where: { postId, userId: ctx.userId, emoji: HELPFUL_EMOJI },
            });
        }
        // A hidden post shows no count, here as on every read.
        const count = gone
            ? 0
            : await tx.channelPostReaction.count({ where: { postId, emoji: HELPFUL_EMOJI } });
        return { count, mine: helpful };
    });
}

/**
 * Delete your own post or reply — SOFT, and for good (#3853).
 *
 * `deletedAt` is the author's own retraction, one of the three removal columns.
 * The words are overwritten and the attachment columns cleared in the SAME
 * statement, so a deleted post holds nothing and `readChannelAttachment` has no
 * key left to serve. The row stays: replies still have their parent, and a
 * notice still resolves its author.
 *
 * What a moderator already holds is untouched. `ReportSnapshot` is a separate
 * copy taken when the notice was filed, so deleting a reported post does not
 * erase the evidence. A photograph or recording has a copy there too, under a
 * key of its own (#3758), so deleting the bytes here does not reach it.
 *
 * Deliberately NOT refused for a banned member, an archived channel or a post
 * already hidden by moderation: taking your own words down is not speaking in
 * the channel. `deletedAt` also wins over a later restore, which clears
 * `removedByModerationAt` only.
 *
 * Deleting twice is a success, because the caller's wish already holds.
 */
export async function deleteOwnChannelPost(ctx: UserContext, postId: string): Promise<void> {
    const attachmentKey = await runInUserContext(ctx, async (tx) => {
        const post = await tx.channelPost.findUnique({
            where: { id: postId },
            select: { authorUserId: true, deletedAt: true, attachmentKey: true },
        });
        if (!post) {
            throw codedNotFound('CHANNEL_POST_NOT_FOUND', 'That post does not exist.');
        }
        if (post.authorUserId !== ctx.userId) {
            // 403 and not the not-found: a channel is public, so the caller is
            // looking at the post. `setQuestionResolved` answers the same way.
            throw codedForbidden(
                'CHANNEL_NOT_THE_AUTHOR',
                'Only the person who wrote a post can delete it.',
            );
        }
        if (post.deletedAt) return null;

        await tx.channelPost.updateMany({
            where: { id: postId, authorUserId: ctx.userId, deletedAt: null },
            data: retractedPostData(new Date()),
        });
        return post.attachmentKey;
    });

    // The stored object goes AFTER the commit and best-effort, as a deleted
    // direct message's does: the row no longer names a key, so the bytes have
    // already stopped being servable. A failure here leaves unreachable
    // garbage; throwing would report a deletion that DID happen as failed.
    if (attachmentKey) {
        try {
            await getStorageProvider().delete(attachmentKey);
        } catch (err) {
            logger.warn('channel.attachment_object_delete_failed', {
                component: 'channels',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
}

/**
 * Record who a post mentions — P9.3b (#2937).
 *
 * ## Mentions are EXPLICIT IDS, never parsed from the body
 *
 * Measured 2026-11-09: **there is no person handle in this product.**
 * `PersonProfile` carries `userId` and `displayName` and no handle, and the DM
 * surface's `resolveHandleRecipient` resolves a FARM handle to that farm's
 * active owner — not a person handle. So `@Иван` is display text with nothing
 * to resolve it against.
 *
 * Three reasons that is the better shape anyway, and the third is a trap this
 * repo has already paid for:
 *
 *   1. the CAP is enforceable — a cap over a parsed list is advisory;
 *   2. the PUSH target is unambiguous, and P9.3 pushes for mentions and
 *      replies and nothing else;
 *   3. **JavaScript's `\b` and `\w` are ASCII-ONLY**, so `/@\w+/` matches
 *      nothing in `@Иван`. A parser would have looked correct, passed its
 *      English fixtures, and mentioned nobody in Bulgarian — which is every
 *      real user. Recorded in this repo as a negated guard passing vacuously
 *      against `/\bимот/`.
 *
 * ## A mention must name a MEMBER, and a non-member is DROPPED not refused
 *
 * A channel is public, so anyone may post; five mentions per post across many
 * channels reaches a lot of people who never joined anything. Restricting the
 * addressable set to members bounds the reach rather than just the rate, and it
 * matches what the gesture means. A non-member can still READ the post.
 *
 * Dropped rather than refused so a stale picker does not fail the whole post —
 * the caller is told how many were recorded.
 */
/**
 * Which of the requested mentions may be RECORDED — resolved BEFORE the
 * transaction opens, and that placement is the whole point.
 *
 * ## Why this cannot happen inside the transaction
 *
 * `channel_membership_select` admits the caller's OWN ROW ONLY, forced by
 * P8.1's recursion rule. So inside `runInUserContext` an author cannot see
 * whether the person they are mentioning is a member — the read returns
 * nothing and every mention is silently dropped. I wrote exactly that first,
 * and `p9-3b-threads-mentions` reported `mentionsRecorded: 0` with no error,
 * which is the shape that constraint always produces.
 *
 * Reading it PRIVILEGED inside the transaction is the other trap: a second
 * pool connection taken while the first is held is #1191's P0.8 deadlock at
 * `PG_POOL_MAX`.
 *
 * So the resolution happens here, outside any transaction, on the global
 * client. The TOCTOU window — somebody leaving the channel between this check
 * and the insert — is harmless for a mention and is the price of not holding
 * two connections.
 */
/**
 * Which farm a post is being made AS — #2989.
 *
 * ## The farm is SUPPLIED, and #2989's premise about where from was wrong
 *
 * That issue says to take it from "the tenant slug already present in the
 * posting request's own path". There is no such slug: channel routes are
 * `/api/social/channels/...`, person-scoped, because the DM and channel
 * policies key on `app.user_id` and a tenant route would read zero rows with
 * no error (#1664). The PAGE is at `/t/{slug}/channels`, the API is not.
 *
 * So the client sends it and this validates it. It is not forgeable: an
 * ACTIVE membership of that farm is required, which is the same bar posting
 * anywhere else in the product clears.
 *
 * ## A missing slug is recorded as NULL, never guessed
 *
 * The read-time rule this column exists to avoid is "oldest membership, then
 * id", and applying it at write time would be the same guess merely frozen —
 * a person in three farms would have one picked for them and the post would
 * claim a farm they did not choose. Null renders as the name alone, which is
 * honest, and it is what a post by somebody in no farm shows anyway.
 *
 * ## A slug the caller is not in is REFUSED, not downgraded to null
 *
 * The client is asserting "I am posting as this farm" and the assertion is
 * false; recording null would hide a client bug and publish a post under the
 * wrong attribution. One code covers "no such farm" and "not your farm"
 * deliberately — two would make this an enumeration oracle for farm slugs.
 *
 * On the GLOBAL client and outside any transaction, for `resolveMentionable`'s
 * reason one level over: `TenantMembership` is RLS-keyed on `app.tenant_id`,
 * which `runInUserContext` does not set, so this read inside the posting
 * transaction would match nothing and every post would silently record null.
 */
async function resolveAuthorTenantId(
    userId: string,
    tenantSlug: string | undefined,
): Promise<string | null> {
    return resolveActingFarmId(userId, tenantSlug);
}

export async function resolveMentionable(
    channelId: string,
    authorUserId: string,
    mentionUserIds: readonly string[],
): Promise<string[]> {
    if (mentionUserIds.length === 0) return [];
    if (mentionUserIds.length > CHANNEL_MENTION_MAX) {
        throw codedBadRequest(
            'CHANNEL_TOO_MANY_MENTIONS',
            'A post may mention at most five people.',
            { max: CHANNEL_MENTION_MAX, given: mentionUserIds.length },
        );
    }

    // Deduplicated before the read, so a body naming somebody twice costs one
    // lookup and cannot notify twice. `@@unique([postId, userId])` would refuse
    // the second row anyway; this keeps the COUNT honest.
    //
    // A SELF-mention is dropped rather than refused: a picker allows it, and
    // pushing somebody about their own post is the kind of detail nobody files
    // a bug for and everybody notices.
    const wanted = [...new Set(mentionUserIds)].filter((id) => id !== authorUserId);
    if (wanted.length === 0) return [];

    const members = await prisma.channelMembership.findMany({
        where: { channelId, userId: { in: wanted }, bannedAt: null },
        select: { userId: true },
    });

    // ONE query for every candidate, then a filter — not a lookup per mention,
    // which is the N+1 the D1 guardrail refuses.
    const memberIds = new Set(members.map((m) => m.userId));
    return wanted.filter((id) => memberIds.has(id));
}

/**
 * Write the mention rows, inside the caller's transaction.
 *
 * `channel_post_mention_insert` (P9.3b) bounds this to a post the caller
 * AUTHORED, which is what made a user-context write possible at all — P9.1
 * withheld the arm because a mention is a push trigger, and authorship plus an
 * unbanned membership is what answers that.
 */
export async function recordMentions(
    tx: Parameters<Parameters<typeof runInUserContext>[1]>[0],
    postId: string,
    recordable: readonly string[],
): Promise<number> {
    if (recordable.length === 0) return 0;
    await tx.channelPostMention.createMany({
        data: recordable.map((userId) => ({ postId, userId })),
    });
    return recordable.length;
}

/** Why a person is being told. Decides the push copy and nothing else. */
type ChannelNotifyReason = 'mention' | 'reply';

interface ChannelTarget {
    userId: string;
    reason: ChannelNotifyReason;
}

interface ChannelActivityTargets {
    channelId: string;
    /**
     * The post this event is ABOUT — the reply, never its parent.
     *
     * Not used by the SSE half, which deliberately carries the CHANNEL id
     * (`StreamFrame`: a client with a message id still has to work out where
     * to put it, and `readConversation`'s sibling here is keyed by channel).
     * It is the push DESTINATION: since #3030 the link is the five-segment
     * permalink `/channels/{channelId}/posts/{postId}`, which agrent-ios has
     * parsed since their #591 and which the web now answers with a page — so
     * the push opens the post itself rather than the channel it sits in.
     */
    postId: string;
    authorUserId: string;
    mentionedUserIds: readonly string[];
    /** The author of the post being replied to, or null for a top-level post. */
    parentAuthorUserId: string | null;
    /** P11.2 — the post's commit time, for the delivery SLO. */
    occurredAt: Date;
}

/**
 * Who may be TOLD about a post — the mute and the ban are applied here.
 *
 * ## TWO causes, ONE event — and the `Set` is NOT what achieves that
 *
 * P9.3 notifies for mentions and replies and nothing else — never for an
 * ordinary post, which would make every member of a 2,000-member crop channel
 * reachable by anybody who joined it. A reply that also mentions its parent's
 * author is ONE act and must produce ONE event.
 *
 * The obvious claim is that the `new Set` below is what holds that, and it is
 * false — MEASURED, by a mutation that removed the `Set` and left every case
 * in `channel-mention-notifies` green. The duplicate dies one line later: the
 * publish iterates the ROWS of a `findMany`, and there is one
 * `ChannelMembership` row per person per channel, so `in: [x, x]` returns one
 * row and one event however many times `x` appears.
 *
 * The `Set` stays, for two smaller reasons rather than the big one: it keeps
 * the `in` list from carrying needless duplicates, and it keeps the
 * `candidates` figure in the log below honest — a count of 2 for one person
 * mentioned twice would make the `suppressed` arithmetic beside it read as a
 * mute that did not happen.
 *
 * Recorded this way rather than quietly deleted, because the mechanism a
 * reader would credit and the mechanism that works are different ones, and
 * the test asserting ONE event is right either way: it grades the OUTCOME, so
 * it survives a future change to which of the two does the work. This is the
 * same shape as `sendDirectMessage`'s `!deduplicated` guard — a condition that
 * cannot be false reads as a safeguard and is one more thing to keep true.
 *
 * ## THE MUTE IS APPLIED HERE, NOT AT THE MENTION
 *
 * `resolveMentionable` deliberately does not filter `mutedAt`: the mention ROW
 * is a record — and the thing the Art 15 export returns — while a mute is a
 * statement about being INTERRUPTED. Filtering earlier would make a muted
 * person's mention vanish from their own data download, which is the opposite
 * of what muting a channel means.
 *
 * ## Banned, and LEFT, are both read as "do not tell me"
 *
 * `bannedAt: null` is required, so a banned member is not notified even though
 * they may still READ the channel. And a parent author who has LEFT has no row
 * at all, so a reply to their old post tells them nothing: leaving discards
 * `lastReadAt` and `mutedAt` (P9.5 — rejoining writes a FRESH row), so there
 * is no preference left to honour and treating the absence as "not interested
 * in this channel" is the only reading that does not invent one.
 *
 * ## PRIVILEGED, and necessarily so
 *
 * `channel_membership_select` admits the caller's OWN ROW ONLY — forced by
 * P8.1's recursion rule — so a user-context read here returns at most the
 * author's own row and every recipient is silently dropped. That is the shape
 * `resolveMentionable` already carries a docblock about, and it is also why
 * this runs after the commit: a privileged read taken while a user-context
 * transaction is still open is #1191's P0.8 deadlock at `PG_POOL_MAX`.
 */
async function reachableTargets(args: ChannelActivityTargets): Promise<ChannelTarget[]> {
    // The REASON per person, because the push copy differs — «Споменаха Ви»
    // is not «Нов отговор». A `Map` rather than two lists so the union and the
    // precedence happen in one place: a reply that also MENTIONS its parent's
    // author is one act, and the MENTION wins because it is the more specific
    // description of what happened. Built mention-first so the later
    // `parentAuthorUserId` write cannot overwrite it.
    const reasons = new Map<string, ChannelNotifyReason>();
    for (const id of args.mentionedUserIds) reasons.set(id, 'mention');
    if (args.parentAuthorUserId && !reasons.has(args.parentAuthorUserId)) {
        reasons.set(args.parentAuthorUserId, 'reply');
    }
    reasons.delete(args.authorUserId);

    const candidates = [...reasons.keys()];
    if (candidates.length === 0) return [];

    /*
     * TWO independent questions, asked in parallel because neither answer
     * feeds the other:
     *
     *   - is this person a reachable MEMBER (joined, not muted, not banned);
     *   - is this person in a BLOCK relationship with the author (#3065).
     *
     * Both read through the global client, which is already how this function
     * reads membership: `superuser_bypass` applies, so neither read depends on
     * a session variable. That matters because `UserBlock` carries arms for
     * BOTH `app.user_id` and `app.actor_user_id` (#1664), and a
     * context-scoped read through the wrong one returns zero rows with no
     * error — which here would look exactly like "nobody is blocked".
     */
    const [rows, blocked] = await Promise.all([
        prisma.channelMembership.findMany({
            where: {
                channelId: args.channelId,
                userId: { in: candidates },
                mutedAt: null,
                bannedAt: null,
            },
            select: { userId: true },
        }),
        blockedAmong(prisma, args.authorUserId, candidates),
    ]);

    /*
     * A BLOCK SUPPRESSES THE INTERRUPTION — #3065.
     *
     * "Channels are public" settles VISIBILITY and says nothing about this.
     * The repo separates the two axes and P5.2b names them: visibility is
     * one-directional and a public channel makes the post readable either
     * way, while CONTACT is bidirectional because "blocking is mutual
     * silence". A push notification is contact — it reaches the blocker's
     * phone, at the blocked person's choosing, with their chosen trigger.
     *
     * So the predicate is `blockedAmong` (bidirectional) and not
     * `amIBlockedByAnyOf` (one-directional): a one-way check would still let
     * the blocker be interrupted by the person they blocked, which is the
     * case this closes.
     *
     * The mention ROW is still written by `recordMentions`. It is a record
     * that the mention happened and it feeds the Art 15 export; what must not
     * happen is the interruption.
     */
    const reachable = rows.filter((r) => !blocked.has(r.userId));

    // The DENOMINATOR beside the answer, because `notified=0` is otherwise
    // ambiguous between "nobody was addressed" and "everybody addressed is
    // muted" — and the defect this closes was a mechanism whose absence was
    // invisible for exactly that kind of reason.
    //
    // SPLIT BY CAUSE since #3065: one `suppressed` total cannot tell a muted
    // channel from a block, and those are different facts about different
    // decisions — a mute is the recipient's preference, a block is a refusal
    // of contact.
    logger.info('channel.activity_targets', {
        component: 'channels',
        channelId: args.channelId,
        candidates: candidates.length,
        reachable: reachable.length,
        suppressedByMembership: candidates.length - rows.length,
        suppressedByBlock: rows.length - reachable.length,
    });
    return reachable.map((r) => ({ userId: r.userId, reason: reasons.get(r.userId)! }));
}

/**
 * Tell the people a post is FOR — #2987.
 *
 * ## What this closes, and why nothing failed before it
 *
 * `recordMentions` was the only writer of `ChannelPostMention` and the GDPR
 * export was the only reader, so a mention's sole observable effect was that
 * it appeared in the mentioned person's Art 15 download, possibly months
 * later. Three docblocks described a push that did not exist — one of them a
 * SECURITY argument (`channel_post_mention_insert` has no `app_user` arm
 * "because a mention is a PUSH TRIGGER") and one of them `mutedAt`'s, a column
 * no writer touched and nothing consulted.
 *
 * Every check stayed green: a missing notification is not a route, no copy was
 * absent because none is composed, and the behavioural suites asserted that
 * the ROW was written — which was true. #2961's rule verbatim: when you add a
 * write, name the read path that makes its effect observable.
 *
 * ## `afterCommit`, and the publish is INSIDE the callback on purpose
 *
 * `runInUserContext` OWNS an after-commit scope (both helpers in
 * `db-context.ts` do, placed outside `$transaction`), so queuing from inside
 * its callback defers correctly and a ROLLBACK drops the queue unrun.
 * `sendDirectMessage` cannot use this — a bare `prisma.$transaction` opens no
 * scope and `afterCommit` there fires `void runEffect(...)` un-awaited, which
 * is #1619 — and the difference is worth naming because the two sit one domain
 * apart.
 *
 * The publish is written INSIDE the callback rather than in a function the
 * callback calls, because `notification-publish-after-commit` is LEXICAL: it
 * asks whether the call sits inside an `afterCommit(` span. A publish one hop
 * away is unwrapped as far as that guard can tell, and it reported exactly
 * that on the first draft of this file — correctly, since the next person to
 * call that helper from somewhere else would not be warned.
 *
 * One consequence is measured and worth relying on: the scope owner AWAITS
 * the drain, so by the time `postToChannel` resolves the event has been
 * published. Replacing `afterCommit` with an un-awaited `void (async () =>
 * …)()` reddened 12 of 14 cases in `channel-mention-notifies` — not because
 * the rollback leaked, but because the publish had not happened yet when the
 * caller looked. So this is not fire-and-forget with respect to the REQUEST;
 * it is one indexed membership query on the response path, which is the price
 * of the event being observable at all.
 *
 * ## BOTH halves are delivered, and this paragraph used to say otherwise
 *
 * It read "This is the SSE half… a person with it closed learns nothing until
 * they open it", which was true of the first PR and is the exact defect
 * #2987 was filed about — a docblock describing the state of a push. The
 * person-scoped transport exists now: `sendApnsToPerson` and
 * `sendWebPushToPerson` read devices through `runWithoutRls` rather than
 * binding a tenant, `resolvePersonDelivery` takes the STRICTEST of a person's
 * per-farm preferences because a tenantless event belongs to none of those
 * farms, and `person-push-send` delivers one person per job.
 *
 * What was true and stays true is WHY none of that could reuse the existing
 * path: `PushSubscription.tenantId` is NOT NULL, `sendApnsToUser` binds RLS
 * through `runInTenantContext`, and `UserNotificationPreference` is per
 * (user, farm). Resolving a tenant from the recipient would both invent a farm
 * for a person-scoped obligation — P5.4a's objection for
 * `NotificationOutbox` — and pick WRONG, since registration is tenant-scoped
 * and a person in three farms may hold a row under only one of them.
 *
 * Two things are still owed and are issues rather than sentences here. Quiet
 * hours SUPPRESS instead of deferring, because a tenantless event writes no
 * `Notification` row for a 06:00 summary to count (#3020). And `mutedAt` is
 * honoured in `reachableTargets` while still having no WRITER, so the mute it
 * respects cannot yet be set by anybody (#2990).
 *
 * ## One push per person per channel per 30 seconds
 *
 * Owner ruling 2026-12-21, the P9 standing rule. `claimChannelPushSlot`
 * (`@/lib/channels/push-throttle`) takes a 30 s Redis key per (recipient,
 * channel) before a `person-push-send` is enqueued. A later event in the
 * window is HELD, never dropped: it is noted against the window, its own send
 * runs `throttled` (so quiet hours still write one deferral row per event),
 * and ONE `channel-push-trailing` per window tells the person at its end that
 * there is more, after re-checking mute, ban, block and visibility. The SSE
 * frame is never throttled. Every Redis step fails OPEN, because a missed
 * throttle costs one extra push and a failed push costs the message — and a
 * push that fails to enqueue gives its window back.
 */
export function queueChannelActivityNotify(args: ChannelActivityTargets): void {
    afterCommit('channel-activity-notify', async () => {
        const targets = await reachableTargets(args);
        if (targets.length === 0) return;

        // ── the SSE half, unchanged ──
        for (const t of targets) {
            // The CHANNEL id, never the post id — see `StreamFrame`. The
            // publisher returns void by design: the post is committed by the
            // time this runs, a lost event degrades to the client's REST
            // refetch, and this cannot become a new unhandled-rejection path.
            publishChannelActivityEvent(t.userId, { id: args.channelId }, args.occurredAt);
        }

        // ── the BACKGROUND PUSH half — #2987 PR B ──
        //
        // ONE query for every recipient's language and one for the channel's
        // names, then a job per person. Not a read per recipient: five
        // mentions would be five queries inside a post's response path, which
        // is the D1 N+1 the query-shape guardrail refuses.
        const [channel, users] = await Promise.all([
            prisma.channel.findUnique({
                where: { id: args.channelId },
                select: { nameBg: true, nameEn: true },
            }),
            prisma.user.findMany({
                where: { id: { in: targets.map((t) => t.userId) } },
                select: { id: true, uiLanguage: true },
            }),
        ]);
        // A channel that vanished between the post and this drain has no name
        // to put in the copy. Skipped rather than pushed with a blank, because
        // «Някой Ви спомена в .» is worse than no notification.
        if (!channel) return;
        const languageOf = new Map(users.map((u) => [u.id, u.uiLanguage]));

        // One push per person per channel per 30 s (owner ruling 2026-12-21).
        // Claimed together, so the post's response waits on Redis once rather
        // than once per recipient; each claim fails OPEN on its own.
        // Each claim records WHEN it returned: a window's deadline is measured
        // from its own claim, not from when the slowest of them came back.
        const claims = await Promise.all(
            targets.map(async (t) => {
                const claim = await claimChannelPushSlot(t.userId, args.channelId);
                return { claim, claimedAt: Date.now() };
            }),
        );
        const held = claims.filter((c) => !c.claim.send).length;
        if (held > 0) {
            logger.info('channel.push_throttled', {
                component: 'channels',
                channelId: args.channelId,
                recipients: targets.length,
                throttled: held,
            });
        }

        let failed = 0;
        // In PARALLEL, each recipient caught on its own. A sequential loop
        // made a Redis outage cost every recipient's command timeout in turn
        // (5 s each) before the post's response came back.
        await Promise.all(targets.map(async (t, i) => {
            const { claim, claimedAt } = claims[i]!;
            try {
                // The RECIPIENT's language, never the author's. `translateFor`
                // with an explicit locale is the rule for anything addressed to
                // somebody else; `getTranslations()` would resolve the request
                // cookie, which here belongs to the person who posted.
                const locale = resolveRecipientLocale(languageOf.get(t.userId));
                const key = t.reason === 'mention'
                    ? 'notifications.social.channelMention'
                    : 'notifications.social.channelReply';
                // The channel NAME is the entity, and naming it is the 2026-11-01
                // ruling ("keep the KEY, drop the free text") applied here: it is
                // platform-seeded reference data carried in both locales by
                // `Channel.nameBg`/`nameEn`, not a farmer's prose. The POST's body
                // is what must never travel — and `ChannelPost.body` is plaintext
                // at rest (P9.1, so P9.7 can search it), so nothing but this rule
                // stops it.
                const channelName = locale === 'bg' ? channel.nameBg : channel.nameEn;
                const pushBody = await translateFor(locale, `${key}.pushBody`, {
                    channel: channelName,
                });
                // Everything but `body`, which each enqueue below sets inline:
                // `push-payload-carries-no-free-text` reads the object literal at
                // the call, and a payload passed by name would be invisible to it.
                const payload: Omit<PersonPushSendPayload, 'body'> = {
                    recipientUserId: t.userId,
                    title: await translateFor(locale, `${key}.title`),
                    // Root-relative, which is the shape agrent-ios asked for: the
                    // server owns it, so correcting it never needs a client
                    // release. NOT tenant-prefixed — a channel has no farm.
                    // The path WITHOUT `/t/{slug}`: a channel has no farm, so
                    // `person-push-send` resolves one for the RECIPIENT and
                    // composes the link. A bare path is what #2932 cost.
                    //
                    // THE FIVE-SEGMENT PERMALINK, since #3030 built the page it
                    // needs. Of the three shapes agrent-ios honours, this is the
                    // only one that is a DESTINATION on both clients: the
                    // four-segment `/channels/{id}` loses the post, and the
                    // `?post={postId}` query form this carried until now resolved
                    // on the web to the top of a channel feed that ignored the
                    // parameter — so a farmer tapping a notification about their
                    // own mention arrived at a search rather than an answer.
                    //
                    // The ORDER was the safe part and is worth keeping in mind
                    // for the next one of these: the page landed first, because
                    // `person-push-link-resolves` grades every notification
                    // destination against the real `(app)` page routes and
                    // refuses a path that resolves to nothing. Emitting the
                    // longer path first would have been #2932 again — a link in
                    // somebody's notification tray pointing at a 404.
                    farmRelativePath: `/channels/${args.channelId}/posts/${args.postId}`,
                    // Per CHANNEL rather than per post, deliberately: a busy
                    // channel should supersede its own banner rather than stack a
                    // column of them. The reason is in the key so a mention does
                    // not silently replace a reply notification and vice versa.
                    collapseKey: `channel-${args.channelId}-${t.reason}`,
                    // The subject in PIECES, so quiet hours can hold this push and
                    // #3020's 06:00 summary can rebuild the permalink rather than
                    // replaying a path stored last night.
                    subject: {
                        kind: t.reason === 'mention' ? 'CHANNEL_MENTION' : 'CHANNEL_REPLY',
                        channelId: args.channelId,
                        postId: args.postId,
                    },
                    // P11.2 — the delivery SLO times commit → sent.
                    occurredAt: args.occurredAt.toISOString(),
                };

                if (!claim.send) {
                    // HELD by the window. The SSE frame above already went
                    // out; what is held is the interruption, and it is not
                    // dropped:
                    //   - the event is noted (with its reason) against the
                    //     open window, and ONE `channel-push-trailing` per
                    //     window (the jobId dedupes) tells the person at its
                    //     end that there is more — or, in quiet hours, writes
                    //     the deferral rows still missing;
                    //   - its own send still runs, `throttled`, so an event
                    //     held during quiet hours is recorded at once.
                    // A note that cannot be written, or a trailing job that
                    // cannot be scheduled, means nothing would ever tell the
                    // person — so the event is sent as an ordinary push
                    // instead. Fail open: one extra push beats a lost one.
                    const noted = await noteHeldChannelPush(
                        t.userId, args.channelId, claim.windowId,
                        { postId: args.postId, reason: t.reason },
                    );
                    let scheduled = false;
                    // A note written after its window closed is in a set whose
                    // trailing job may already have run: not relied on.
                    if (noted && Date.now() < claimedAt + claim.endsInMs) {
                        try {
                            await enqueue(
                                'channel-push-trailing',
                                {
                                    recipientUserId: t.userId,
                                    channelId: args.channelId,
                                    windowId: claim.windowId,
                                },
                                {
                                    jobId: jobIdFor(
                                        'channel-push-trailing',
                                        t.userId,
                                        args.channelId,
                                        claim.windowId,
                                    ),
                                    // A little past the close, so the next
                                    // claim finds the window gone rather than
                                    // racing it.
                                    delay: claim.endsInMs + TRAILING_PUSH_GRACE_MS,
                                },
                            );
                            scheduled = true;
                        } catch (err) {
                            logger.warn('channel.push_trailing_unscheduled', {
                                component: 'channels',
                                channelId: args.channelId,
                                error: err instanceof Error ? err.message : String(err),
                            });
                        }
                    }
                    if (scheduled) {
                        await enqueue('person-push-send', {
                            ...payload,
                            body: pushBody,
                            throttled: true,
                        });
                        return;
                    }
                }

                await enqueue('person-push-send', {
                    ...payload,
                    body: pushBody,
                });
            } catch (err) {
                // ONE recipient's failure. Without this catch a throw here
                // dropped the pushes of everyone after them in the loop and
                // left their windows claimed. A window this recipient opened
                // and never used is given back, so it cannot hide their next
                // push for 30 s.
                failed += 1;
                if (claim.send && claim.windowId) {
                    await releaseChannelPushSlot(t.userId, args.channelId, claim.windowId);
                }
                logger.error('channel.push_enqueue_failed', {
                    component: 'channels',
                    channelId: args.channelId,
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }));
        if (failed > 0) {
            // Each failure was logged above; this is the run's total.
            logger.error('channel.push_enqueue_incomplete', {
                component: 'channels',
                channelId: args.channelId,
                failed,
                recipients: targets.length,
            });
        }
    });
}
