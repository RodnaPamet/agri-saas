/**
 * Direct messages between people — P8.2 (#2796).
 *
 * The tables, their policies and their encryption classification are P8.1
 * (#2795). This is the code that writes them.
 *
 * ## Person-scoped, which decides the runner and therefore the routes
 *
 * A direct conversation is between PEOPLE who may share no farm, so these
 * tables carry no `tenantId` and every policy keys on `app.user_id` — the
 * variable `runInUserContext` sets. `runInTenantContext` sets
 * `app.actor_user_id` and deliberately not `app.user_id`, so a tenant route
 * would read ZERO rows with no error, which is indistinguishable from an empty
 * inbox. That is #1664, and it is why these routes live under
 * `/api/social/` and authenticate with `getUserCtx`.
 *
 * ## Two execution paths, and which one a function takes is not a style choice
 *
 * **User context** wherever the database can be the authority:
 * `editDirectMessage`, `deleteDirectMessage`, `markConversationRead`, the
 * reactions and every read. `person-blocks.ts` states the principle — the
 * policy's `USING`/`WITH CHECK` is the control, and a redundant application
 * check "would look like the control and would be the thing a future refactor
 * simplifies away, leaving the impression that the guard was there".
 *
 * **Privileged** for the three writes that cannot be: opening a conversation
 * writes the OTHER person's participant row, responding to a request writes
 * `Conversation.state` (which has no `app_user` UPDATE arm, deliberately — one
 * would let a participant accept their own request), and SENDING must stamp
 * `Conversation.lastMessageAt` atomically with the message.
 *
 * ### Why sending is privileged, written down because the alternative looks better
 *
 * `direct_message_insert`'s `WITH CHECK` already encodes the whole rule, so
 * inserting under user context and stamping afterwards is the obvious design.
 * It does not work: the stamp is an UPDATE on `Conversation`, which has no
 * `app_user` arm, and a privileged write INSIDE an open `runInUserContext`
 * transaction takes a second pool connection while holding one — #1191's P0.8
 * deadlock at `PG_POOL_MAX`.
 *
 * A `SECURITY DEFINER` trigger on `DirectMessage` was the next candidate and
 * was measured rather than reasoned about. It WORKS — and only because the
 * definer is a superuser: `superuser_bypass` reads
 * `current_setting('role') != 'app_user'`, and the `role` GUC does NOT change
 * inside a `SECURITY DEFINER` function (measured: `current_user=test`, role
 * GUC still `app_user`), so the write crosses RLS purely on the definer's
 * `rolsuper`/`rolbypassrls`. In the test database `test` is `super=true
 * bypassrls=true`; in production the app's role is too. So the mechanism
 * depends on the application running as a superuser, and it would break
 * SILENTLY the day somebody hardens that — leaving a stranger able to send
 * without limit. An explicit privileged client is the same power named out
 * loud.
 *
 * So the `WITH CHECK` is a BACKSTOP here rather than the live control, and
 * that is what P8's phase note asks for in any case: "enforced in the usecase
 * AND in `WITH CHECK`". The usecase half is below; the database half protects
 * any future caller that is not this file, and is exercised by
 * `tests/integration/p8-1-direct-message-rls.test.ts`.
 *
 * ## A non-participant gets the SAME not-found a missing conversation gets
 *
 * P8's note: "Non-participants get 404, not 403." A 403 confirms the
 * conversation exists. The same applies to a BLOCK: a blocked caller must not
 * be able to tell a block from a conversation that is not there, which is the
 * silence P5.2b's owner ruling requires and which
 * `tests/unit/person-block-is-silent.test.ts` asserts as a COMPARISON rather
 * than as "it was refused".
 *
 * ## Blocks are enforced HERE because SQL cannot
 *
 * `conversation_participant_select` admits the caller's own row only — forced,
 * because a policy admitting "every participant of a conversation I am in"
 * must ask that table whether I am in it, which Postgres refuses as infinite
 * recursion. So SQL cannot name the counterparty, so a `WITH CHECK` asking
 * "has the counterparty blocked me" would return only the caller and be
 * VACUOUSLY true. The migration says so; this file is the other half.
 *
 * `personBlockExists` and `amIBlockedByAnyOf` come from `person-blocks.ts`,
 * MOVED there by this PR rather than copied. Two spellings of one policy is
 * how the two answers diverge, and #1664 is that bill already paid.
 */
import type { UserContext } from '@/app-layer/types';
import { runInUserContext, type PrismaTx } from '@/lib/db-context';
import { encodeCursor, decodeCursor, keysetBefore } from '@/lib/exchange/cursor';
import { runWithoutRls } from '@/lib/db/rls-middleware';
import prisma from '@/lib/prisma';
import { getStorageProvider } from '@/lib/storage';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { publishPersonEvent } from '@/lib/notifications/notification-bus';
import { enqueue } from '@/app-layer/jobs/queue';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { translateFor } from '@/lib/i18n/server-messages';
import { logger } from '@/lib/observability/logger';
import { sanitizePlainText } from '@/lib/security/sanitize';

import { isFarmVerifiedById } from '@/lib/farm-identity/verification-status';

import { personBlockExists, amIBlockedByAnyOf } from './person-blocks';
import { fetchLinkCard } from './direct-message-link-cards';
import {
    farmLabel,
    resolveActingFarmId,
    resolveFarmNames,
    resolvePublishedFarmNames,
    resolvePublishedNames,
} from './person-attribution';

/**
 * The same bound `ExchangeMessage` uses. Not a new number: a farmer writing to
 * a farm has no reason to need more room than one writing about a listing, and
 * two different caps would be a difference nobody chose.
 */
export const DM_MAX_BODY_LENGTH = 4000;

/** What a reaction may be. Short enough that no prose fits — see the schema. */
export const DM_MAX_EMOJI_LENGTH = 16;

/**
 * Messages per page of a conversation — #2820.
 *
 * The same 100 `getExchangeThread` uses. Not a new number: a DM timeline and
 * an exchange thread are the same screen with different participants, and two
 * page sizes would be a difference nobody chose.
 */
export const DM_MESSAGE_PAGE_SIZE = 100;

/**
 * What a message CARRIES, beside its text.
 *
 * Sub-objects rather than loose columns, so "is there a photo" is ONE null
 * check instead of four fields that can disagree — a row with a mime and no
 * key is not a state any client should have to reason about.
 *
 * `attachmentKey` is deliberately NOT in the payload. The egress route is
 * `/api/social/messages/{messageId}/photo`, which a client derives from the
 * message id it already has, so the locator buys nobody anything — and the
 * route authorises by RLS participation rather than by possession of the key,
 * which is exactly why it does not need to travel.
 */
export interface MessageAttachmentView {
    readonly mime: string | null;
    readonly bytes: number | null;
    readonly sha256: string | null;
}

/** The stored card. A SNAPSHOT: `fetchedAt` null means the fetch was refused. */
export interface MessageLinkCardView {
    readonly url: string;
    readonly title: string | null;
    readonly description: string | null;
    readonly fetchedAt: Date | null;
}

/**
 * The message this one replies to, for the quoted preview — #2829.
 *
 * A SEPARATE object rather than a bare `replyToMessageId`, and that is the
 * whole reason the field exists. The target may sit OUTSIDE the page the
 * client is holding: a reply to something from last week arrives on a page
 * whose oldest row is from today, so a client given only an id cannot resolve
 * it without a second request per reply — which is the N+1 shape D1 forbids,
 * moved to the network.
 *
 * `body` is null when the target was DELETED, and `deleted` says which of the
 * two reasons it is null. A photo-only message has a null `body` too (P8.6
 * made the column nullable), so without the flag a client cannot tell «this
 * was retracted» from «this was a photograph» and would render the wrong copy
 * for one of them.
 *
 * The body is returned IN FULL rather than truncated. A quote is displayed as
 * one clamped line, and clamping is a display decision the client already
 * makes in CSS; baking a server-side cap in would mean picking a width here.
 * It discloses nothing new either — the target is in the SAME conversation
 * (the `direct_message_reply_same_conversation` trigger guarantees it), so a
 * reader who can see this message can already page back to that one.
 *
 * `attachment` and `linkCard` are deliberately ABSENT. A quote is a line of
 * text; re-serving a photograph's metadata inside every reply to it would put
 * the same bytes in the payload once per reply, and the client has the
 * message id if it wants the real thing.
 */
export interface MessageReplyView {
    readonly id: string;
    readonly senderUserId: string;
    readonly body: string | null;
    readonly deleted: boolean;
}

/**
 * Who a person is, as shown beside what they wrote — owner ruling 2026-12-22.
 *
 * `displayName` is their PUBLISHED `PersonProfile.displayName`, never
 * `User.name`; `farmName` is the farm recorded on their participant row for
 * THIS conversation. Either may be null and both may be: a client then shows a
 * neutral label, never an id and never an empty header. The rules are
 * `person-attribution`'s, shared with channels.
 */
export interface PersonIdentityView {
    readonly displayName: string | null;
    readonly farmName: string | null;
}

/**
 * The OTHER participant, as the caller is shown them. `userId` is null while
 * the caller opened the conversation and the other person has not written —
 * see {@link counterpartyOf}.
 */
export interface CounterpartyView extends PersonIdentityView {
    readonly userId: string | null;
}

const NO_IDENTITY: PersonIdentityView = Object.freeze({ displayName: null, farmName: null });

/** The public part of a participant's identity — `hasWritten` stays server-side. */
function identityOf(p: ParticipantIdentity | undefined): PersonIdentityView {
    return p ? { displayName: p.displayName, farmName: p.farmName } : NO_IDENTITY;
}

export interface DirectMessageView {
    readonly id: string;
    readonly senderUserId: string;
    /**
     * Who sent it (2026-12-22). KEPT on a deleted message: the sender is
     * already named in the conversation header, so withholding it here would
     * hide nothing — unlike a channel, where a hidden post's author is shown
     * nowhere else.
     */
    readonly sender: PersonIdentityView;
    readonly body: string | null;
    readonly createdAt: Date;
    readonly editedAt: Date | null;
    readonly deletedAt: Date | null;
    readonly reactions: readonly { readonly userId: string; readonly emoji: string }[];
    /**
     * The photograph, or null.
     *
     * ADDED HERE ALONGSIDE `linkCard` because the two are the same omission.
     * P8.6's photo half (#2852) shipped `sendDirectPhoto` and
     * `readDirectPhoto` and never put the attachment columns in THIS select,
     * so a client fetching a conversation saw a photo message as `body: null`
     * with nothing saying a photograph existed — sendable, fetchable by a
     * client that already knew, and invisible to one reading the timeline.
     * Adding `linkCard` without it would have shipped a payload that describes
     * link cards and not photographs, which reads as a decision.
     */
    readonly attachment: MessageAttachmentView | null;
    readonly linkCard: MessageLinkCardView | null;
    /** What this message replies to, or null — see `MessageReplyView`. */
    readonly replyTo: MessageReplyView | null;
}

/**
 * «Видяно» (OD19, #3859): the newest of the CALLER's own messages the other
 * person has seen, and when. One message rather than a cursor, so a client
 * compares no clocks: it shows the time under that message and nothing else.
 */
export interface ReadReceiptView {
    readonly messageId: string;
    readonly readAt: Date;
}

export interface ConversationView {
    readonly id: string;
    readonly state: 'REQUEST' | 'ACCEPTED' | 'DECLINED';
    readonly initiatedByUserId: string;
    /**
     * The other person, for the header — including on a REQUEST, which is
     * where a recipient most needs to know who is writing. Null only if the
     * other participant row cannot be found, which a 1:1 conversation does
     * not produce.
     */
    readonly counterparty: CounterpartyView | null;
    readonly lastMessageAt: Date | null;
    readonly lastReadAt: Date | null;
    /** Null whenever there is nothing to show, and never says which reason. */
    readonly readReceipt: ReadReceiptView | null;
    /**
     * ONE PAGE, oldest-first for display — #2820.
     *
     * The first draft of this function had no `take` at all, so a long
     * conversation was one unbounded query AND one decrypt per row, since
     * `body` is in `ENCRYPTED_FIELDS`. CI was green because D2's unbounded-read
     * budget scans `src/app-layer/repositories` only and this is a usecase —
     * a real gate whose population my code sat one directory outside.
     */
    readonly messages: readonly DirectMessageView[];
    /**
     * Pass back as `before` to fetch the page OLDER than this one, or null at
     * the start of the conversation. A chat opens at the bottom and reads
     * backwards, which is why there is no "next".
     */
    readonly olderCursor: string | null;
    readonly hasOlder: boolean;
}

/** One participant's identity, plus whether they have written in that conversation. */
export interface ParticipantIdentity extends PersonIdentityView {
    readonly hasWritten: boolean;
}

/**
 * Every participant's identity, for a SET of conversations — in a FIXED number
 * of statements however many conversations or rows: the participant rows, who
 * has written, the published person names, the registered and the published
 * farm names. Never one per row (the inbox calls this for a whole page).
 *
 * THE FARM is shown by `farmLabel`'s rule (`person-attribution.ts`): the
 * farm's PUBLISHED public name whenever its page is live; otherwise its
 * registered name only for a person who has WRITTEN in this conversation;
 * otherwise null. A recipient reached through a handle who has not answered is
 * therefore named by the public page that led to them, or not at all — never
 * by a registered name that, for a sole trader, is the person's own.
 *
 * PRIVILEGED, like `conversationMembers`: `conversation_participant_select`
 * admits the caller's own row only, so a user-context read could not see the
 * other person's recorded farm. That is why every caller must have passed the
 * participation and block checks for these conversations FIRST — the inbox
 * only asks about conversations its own user-context query returned, and
 * `readConversation` only after `assertMaySeeConversation`. A blocked person
 * therefore never reaches here and learns nothing new.
 *
 * Read OUTSIDE any user-context transaction, for #1191.
 */
export async function resolveConversationIdentities(
    conversationIds: readonly string[],
): Promise<Map<string, Map<string, ParticipantIdentity>>> {
    const ids = [...new Set(conversationIds)];
    const out = new Map<string, Map<string, ParticipantIdentity>>();
    if (ids.length === 0) return out;

    const [rows, writers] = await Promise.all([
        prisma.conversationParticipant.findMany({
            where: { conversationId: { in: ids } },
            select: { conversationId: true, userId: true, farmTenantId: true },
            // 1:1 today (`p8-9-hardening`); the bound allows the same ten per
            // conversation `conversationMembers` does.
            take: ids.length * 10,
        }),
        // Who has written, one row per (conversation, sender) — a deleted
        // message still counts: the person did write there.
        prisma.directMessage.groupBy({
            by: ['conversationId', 'senderUserId'],
            where: { conversationId: { in: ids } },
        }),
    ]);
    const wrote = new Set(writers.map((w) => `${w.conversationId}:${w.senderUserId}`));
    const farmIds = rows.map((r) => r.farmTenantId);
    const [names, registered, published] = await Promise.all([
        resolvePublishedNames(prisma, rows.map((r) => r.userId)),
        resolveFarmNames(prisma, farmIds),
        // `FarmBrand` is tenant-scoped and these farms are not the caller's.
        runWithoutRls({ reason: 'dm-farm-attribution' }, (db) =>
            resolvePublishedFarmNames(db, farmIds)),
    ]);
    for (const r of rows) {
        let people = out.get(r.conversationId);
        if (!people) {
            people = new Map();
            out.set(r.conversationId, people);
        }
        const hasWritten = wrote.has(`${r.conversationId}:${r.userId}`);
        people.set(r.userId, {
            displayName: names.get(r.userId) ?? null,
            farmName: r.farmTenantId
                ? farmLabel(published.get(r.farmTenantId), registered.get(r.farmTenantId), hasWritten)
                : null,
            hasWritten,
        });
    }
    return out;
}

/**
 * The participant who is not `me`, as `me` is shown them, or null.
 *
 * `userId` is WITHHELD — null — while `me` opened the conversation and the
 * other person has not written in it. Otherwise opening a conversation from a
 * farm handle would hand a stranger the owner's id, and with it their photo
 * (`/api/account/avatar/{userId}`), before that owner had said anything. Once
 * they write, their id is on their messages anyway.
 */
export function counterpartyOf(
    people: ReadonlyMap<string, ParticipantIdentity> | undefined,
    me: string,
    initiatedByUserId: string,
): CounterpartyView | null {
    if (!people) return null;
    for (const [userId, identity] of people) {
        if (userId === me) continue;
        const withheld = initiatedByUserId === me && !identity.hasWritten;
        return {
            userId: withheld ? null : userId,
            displayName: identity.displayName,
            farmName: identity.farmName,
        };
    }
    return null;
}

/** The one not-found every refusal in this module collapses to. */
function notThere(): never {
    throw codedNotFound('CONVERSATION_NOT_FOUND', 'Not found.');
}

function messageNotThere(): never {
    throw codedNotFound('MESSAGE_NOT_FOUND', 'Not found.');
}

/**
 * True when a person block stands between `userId` and any of `others`, in
 * either direction.
 *
 * Both predicates, because they answer different questions (P5.2b):
 * `amIBlockedByAnyOf` is visibility (the blocked party loses sight) and
 * `personBlockExists` is contact (a block is mutual silence). A direct message
 * write needs both.
 */
async function blockStandsBetween(db: PrismaTx, userId: string, others: string[]): Promise<boolean> {
    if (others.length === 0) return false;
    if (await amIBlockedByAnyOf(db, userId, others)) return true;
    for (const other of others) {
        if (await personBlockExists(db, { aUserId: userId, bUserId: other })) return true;
    }
    return false;
}

/**
 * Refuse, with `onRefused`, a direct-message write by `ctx.userId` into
 * `conversationId` unless they are a participant and no person block stands
 * between them and the other party (#3202).
 *
 * WHY THIS IS IN THE USECASE. The SQL policies carry no block clause and
 * cannot: `conversation_participant_select` admits the caller's own row only
 * (a policy may not query its own table — P8.1), so SQL cannot name the
 * counterparty. Every block is therefore a usecase check, and until this
 * helper only `sendDirectMessage` made it — a blocked person could still send
 * photos with captions (delivered live), rewrite earlier messages the blocker
 * still reads, and post short text as reactions.
 *
 * Read on the PRIVILEGED client, before any user-context transaction opens:
 * the participant list is exactly what user context cannot see, and reading it
 * outside the caller's transaction keeps this off a second pool connection
 * (#1191). `onRefused` lets each caller answer with the SAME not-found a
 * missing subject gets, which is what keeps a block silent.
 */
export async function assertMayWriteToConversation(
    ctx: UserContext,
    conversationId: string,
    onRefused: () => never,
): Promise<void> {
    const members = await conversationMembers(conversationId);
    if (!members.includes(ctx.userId)) onRefused();
    const others = members.filter((m) => m !== ctx.userId);
    if (await blockStandsBetween(prisma as unknown as PrismaTx, ctx.userId, others)) onRefused();
}

/**
 * Everybody in the conversation, INCLUDING the caller — read PRIVILEGED.
 *
 * The ONE source every block decision in this module derives the counterparty
 * from. `conversation_participant_select` admits the
 * caller's own row only, so a user-context read cannot name the other person;
 * a privileged read of IDS ONLY is the narrowest thing that can.
 *
 * `readConversation` used to derive the counterparty from the distinct
 * SENDERS of the conversation's messages. That is a different population, and
 * the difference was a disclosure: a recipient who had never written and then
 * blocked the requester was not a sender, so the blocked requester went on
 * reading a conversation that the inbox hid and that `sendDirectMessage`
 * answered not-found for. Two spellings of "who is the other party" is #1664's
 * shape, so there is one now.
 */
async function conversationMembers(conversationId: string): Promise<string[]> {
    const participants = await prisma.conversationParticipant.findMany({
        where: { conversationId },
        select: { userId: true },
        take: 10,
    });
    return participants.map((p) => p.userId);
}

/**
 * Refuse, with `onRefused`, a READ of `conversationId` by `ctx.userId` unless
 * they are a participant and nobody in it has blocked them.
 *
 * VISIBILITY, so one-directional (P5.2b): the blocked party loses sight, the
 * blocker keeps their history. Every read path of a conversation — the
 * timeline, the photo egress, answering a request — goes through this, so the
 * three cannot disagree with each other or with the inbox about whether a
 * conversation exists. Privileged, BEFORE any user-context transaction opens,
 * for the reason `assertMayWriteToConversation` gives (#1191).
 */
export async function assertMaySeeConversation(
    ctx: UserContext,
    conversationId: string,
    onRefused: () => never,
): Promise<void> {
    const members = await conversationMembers(conversationId);
    if (!members.includes(ctx.userId)) onRefused();
    if (await amIBlockedByAnyOf(prisma as unknown as PrismaTx, ctx.userId, members)) onRefused();
}

/**
 * May these two people see each other's receipts now? OD19's whole rule, asked
 * when a reading is RECORDED and again when it is SHOWN:
 *
 *   - both have «Видяно» on, so whoever turns it off neither shows nor sees;
 *   - the conversation is ACCEPTED, so an unanswered request tells nothing;
 *   - no block stands either way;
 *   - neither is waiting to be deleted: they were told they stop being visible
 *     to others at once (#1655).
 *
 * Asking at recording time as well is what keeps a reading done with the
 * switch off private after it is turned on again.
 *
 * Privileged, outside any user-context transaction (#1191), and only after the
 * caller is known to be in the conversation.
 */
async function receiptsShared(state: string, me: string, members: readonly string[]): Promise<boolean> {
    const others = members.filter((m) => m !== me);
    if (state !== 'ACCEPTED' || others.length !== 1 || !members.includes(me)) return false;
    const willing = await prisma.user.count({
        where: { id: { in: [me, others[0]] }, readReceiptsEnabled: true, deletionRequestedAt: null },
    });
    if (willing !== 2) return false;
    return !(await blockStandsBetween(prisma as unknown as PrismaTx, me, others));
}

/** The receipt the caller may be shown. Call only after the visibility check. */
async function readReceiptFor(me: string, conversationId: string): Promise<ReadReceiptView | null> {
    const conversation = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: {
            state: true, openedDirectly: true, initiatedByUserId: true,
            participants: { select: { userId: true, receiptThroughAt: true, receiptAt: true } },
        },
    });
    const theirs = conversation?.participants.find((p) => p.userId !== me);
    if (!conversation || !theirs?.receiptThroughAt || !theirs.receiptAt) return null;
    const members = conversation.participants.map((p) => p.userId);
    if (!(await receiptsShared(conversation.state, me, members))) return null;
    // Written to directly (OD13), they never agreed to this conversation. It
    // tells its opener nothing until they have answered, as a request would not.
    if (conversation.openedDirectly && conversation.initiatedByUserId === me) {
        const answered = await prisma.directMessage.findFirst({
            where: { conversationId, senderUserId: theirs.userId },
            select: { id: true },
        });
        if (!answered) return null;
    }

    // THE message the time belongs to. Once it is deleted there is nothing to
    // show: the one before it was seen earlier, and this time would be false.
    const seen = await prisma.directMessage.findFirst({
        where: {
            conversationId, senderUserId: me, deletedAt: null,
            createdAt: theirs.receiptThroughAt,
        },
        orderBy: { id: 'desc' },
        select: { id: true },
    });
    return seen ? { messageId: seen.id, readAt: theirs.receiptAt } : null;
}

/**
 * At most this many distinct reactions one person may put on one message.
 *
 * A reaction is up to 16 characters the other party sees, so without a cap the
 * reaction list is a second, unbounded message channel beside the body — one
 * that edits and the request rule never looked at. Ten clears any honest use.
 */
export const DM_MAX_REACTIONS_PER_MESSAGE = 10;

/**
 * Refuse an EDIT or a REACTION on `messageId` unless the caller may write into
 * its conversation AND the conversation is ACCEPTED (owner ruling 2026-12-21).
 *
 * The request rule admits ONE message so a stranger can say who they are.
 * Editing that message, or reacting to anything, while the request is pending
 * would be further contact the recipient never agreed to — so neither side
 * may do either until it is accepted, and after a decline nobody may.
 *
 * The block check runs FIRST, so a blocked caller gets the silent not-found
 * rather than learning the state. Then:
 *
 *   * DECLINED → the same not-found a missing message gets. The requester is
 *     told nothing new by it, and the inbox already hides the conversation.
 *   * REQUEST → `DM_REQUEST_NOT_ACCEPTED`. Both parties can see the request is
 *     pending, so a coded refusal discloses nothing and is the honest answer.
 */
async function assertMayAmendMessage(ctx: UserContext, messageId: string): Promise<void> {
    const row = await prisma.directMessage.findUnique({
        where: { id: messageId },
        select: { conversationId: true, conversation: { select: { state: true } } },
    });
    if (!row) messageNotThere();
    await assertMayWriteToConversation(ctx, row.conversationId, messageNotThere);
    if (row.conversation.state === 'DECLINED') messageNotThere();
    if (row.conversation.state !== 'ACCEPTED') {
        throw codedBadRequest(
            'DM_REQUEST_NOT_ACCEPTED',
            'This request has not been accepted yet.',
        );
    }
}

/**
 * `assertMaySeeConversation` for the conversation `messageId` belongs to — the
 * photo egress's entry point, which is addressed by message. A missing message
 * is `onRefused` too, so the four causes stay one answer.
 */
export async function assertMaySeeMessage(
    ctx: UserContext,
    messageId: string,
    onRefused: () => never,
): Promise<void> {
    const row = await prisma.directMessage.findUnique({
        where: { id: messageId },
        select: { conversationId: true },
    });
    if (!row) onRefused();
    await assertMaySeeConversation(ctx, row.conversationId, onRefused);
}

/**
 * The body a message may carry.
 *
 * `sanitizePlainText` TRIMS since #1825, so a whitespace-only message is
 * refused rather than stored — the repo's standard blank check. Sanitising
 * happens HERE, at the usecase, and not at a renderer, because the stored row
 * is read back by the counterparty, by a P5.2 report snapshot if somebody
 * reports it, and by the Art 15 export: three readers, which is the C.5
 * argument in full.
 */
/**
 * A photograph's caption: `cleanBody`'s sanitising and length cap, but optional
 * — a photo alone is a complete message (#3209). `sendDirectPhoto` stored the
 * multipart field after a `.trim()` only.
 */
export function cleanCaption(raw: string | null | undefined): string | null {
    if (raw == null) return null;
    const caption = sanitizePlainText(raw);
    if (!caption) return null;
    if (caption.length > DM_MAX_BODY_LENGTH) {
        throw codedBadRequest('DM_BODY_TOO_LONG', 'That message is too long.');
    }
    return caption;
}

function cleanBody(raw: string): string {
    const body = sanitizePlainText(raw);
    if (!body) throw codedBadRequest('DM_BODY_REQUIRED', 'A message cannot be empty.');
    if (body.length > DM_MAX_BODY_LENGTH) {
        throw codedBadRequest('DM_BODY_TOO_LONG', 'That message is too long.');
    }
    return body;
}

/**
 * A farm handle to the PERSON who should receive the message.
 *
 * Owner ruling 2026-11-06: the farm's ACTIVE OWNER. Measured on production the
 * same day — 4 farms have an active owner and NONE has more than one — so the
 * tie-break below is for a shape the schema permits rather than one the data
 * shows: `admin.owner_management` can add a second OWNER, and then "the owner"
 * stops being a single person.
 *
 * The tie-break is the OLDEST membership, which is deterministic and is the
 * nearest thing to "the farm's principal". It is not a judgement about who
 * should answer — `collapse-to-one-needs-a-total-order` is the reason it is
 * `createdAt` then `id` rather than `createdAt` alone: two memberships created
 * in the same millisecond would otherwise tie and the winner would depend on
 * the plan.
 *
 * ## The ORDER of the three reads is what bounds the bypass
 *
 * See `dm-recipient-resolution` in `rls-middleware.ts`. The published profile
 * is asked FIRST, so an unpublished farm is never resolved to a tenant at all
 * — reversing steps 1 and 2 would make this a handle→tenant oracle for farms
 * that never chose to be public, which is the coupling P6 kept `tenantId` off
 * the projection to avoid. Only a `userId` is returned.
 */
export async function resolveHandleRecipient(handle: string): Promise<string | null> {
    return (await resolveHandleRecipientAndFarm(handle))?.userId ?? null;
}

/**
 * The handles of the farms this person belongs to, so that no screen offers
 * them «Пиши» to their own farm (#3861). In every role: a colleague is reached
 * inside the farm, not through its public page.
 */
export async function ownFarmHandles(userId: string): Promise<string[]> {
    const rows = await prisma.tenantMembership.findMany({
        where: { userId, status: 'ACTIVE', tenant: { farmBrand: { handle: { not: null } } } },
        select: { tenant: { select: { farmBrand: { select: { handle: true } } } } },
        take: 100,
    });
    return rows.flatMap((r) => r.tenant.farmBrand?.handle ?? []);
}

/**
 * {@link resolveHandleRecipient}, also naming the FARM the handle belongs to —
 * which is the farm the recipient is reached AS, and so the one recorded on
 * their participant row when a conversation is opened (2026-12-22). The farm
 * id never leaves the server: only its NAME is ever shown, and only to a
 * participant.
 */
async function resolveHandleRecipientAndFarm(
    handle: string,
): Promise<{ userId: string; tenantId: string } | null> {
    const normalised = handle.trim().toLowerCase();
    if (!normalised) return null;

    return runWithoutRls({ reason: 'dm-recipient-resolution' }, async (db) => {
        // 1. The farm's own decision to be publicly reachable.
        const published = await db.publicFarmProfile.findUnique({
            where: { handle: normalised },
            select: { handle: true },
        });
        if (!published) return null;

        // 2. Only now, the tenant behind that handle.
        const brand = await db.farmBrand.findUnique({
            where: { handle: normalised },
            select: { tenantId: true },
        });
        if (!brand) return null;

        // 3. Only now, that tenant's principal — a userId and nothing else.
        const owner = await db.tenantMembership.findFirst({
            // Not an erased sole owner: the farm answers the same not-found
            // as a farm with no owner, rather than delivering into an account
            // nobody holds.
            where: { tenantId: brand.tenantId, role: 'OWNER', status: 'ACTIVE', user: { pseudonymisedAt: null } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
            select: { userId: true },
        });
        return owner ? { userId: owner.userId, tenantId: brand.tenantId } : null;
    });
}

/**
 * Record the farm `userId` speaks AS in `conversationId` — ONLY if their row
 * has none yet (owner ruling 2026-12-22).
 *
 * First write wins, and the `farmTenantId: null` in the WHERE is what makes it
 * so: a recorded farm is never overwritten, by a later send under another
 * farm, by a reopen through another handle, or by anybody else. Only the
 * caller's OWN row is addressed. `farmTenantId` must already have passed
 * {@link resolveActingFarmId}; a null one writes nothing.
 */
export async function recordActingFarmOnce(
    tx: Pick<typeof prisma, 'conversationParticipant'>,
    conversationId: string,
    userId: string,
    farmTenantId: string | null,
): Promise<void> {
    if (!farmTenantId) return;
    await tx.conversationParticipant.updateMany({
        where: { conversationId, userId, farmTenantId: null },
        data: { farmTenantId },
    });
}

/**
 * What every sent message, words or photograph, leaves on its conversation.
 * Inside the transaction that inserted it: the request rule reads
 * `lastMessageAt`.
 *
 * One's own message is not news to oneself, so the sender's cursor moves too.
 * Only for somebody who had read everything before it, or this would pass over
 * what they have not seen. It records no «Видяно»: nothing new was read.
 */
export async function stampSentMessage(
    tx: Pick<PrismaTx, '$queryRaw' | 'conversation' | 'conversationParticipant'>,
    conversationId: string,
    senderUserId: string,
    at: Date,
): Promise<void> {
    // Locked, so a message landing meanwhile is not taken for one already read.
    await tx.$queryRaw`SELECT 1 FROM "Conversation" WHERE "id" = ${conversationId} FOR UPDATE`;
    const before = await tx.conversation.findUnique({
        where: { id: conversationId },
        select: { lastMessageAt: true },
    });
    await tx.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: at } });
    await tx.conversationParticipant.updateMany({
        where: {
            conversationId,
            userId: senderUserId,
            ...(before?.lastMessageAt ? { lastReadAt: { gte: before.lastMessageAt } } : {}),
        },
        data: { lastReadAt: at },
    });
}

/**
 * Open a conversation with the person behind a farm handle, or return the one
 * that already exists.
 *
 * Idempotent on purpose: pressing «Съобщение» twice is one conversation. The
 * existing-conversation lookup is what makes a REQUEST unrepeatable — a
 * stranger cannot escape the one-message rule by opening a second thread,
 * because there is no second thread to open.
 *
 * OD13 (#3859): a member of a VERIFIED farm, speaking as it, asks nobody. The
 * conversation simply starts ACCEPTED, so neither the send path nor
 * `direct_message_insert` has a second rule to keep in step. Blocks and the
 * hourly limit are asked before any of this and apply to everybody.
 */
export async function openConversationFromHandle(
    ctx: UserContext,
    handle: string,
    /**
     * The farm the OPENER speaks as, by slug (2026-12-22). Optional — an older
     * client sends none and the opener's farm stays NULL until their own
     * first send names one. Refused, before anything is written, when the
     * caller is not an ACTIVE member of it.
     */
    tenantSlug?: string,
): Promise<{ conversationId: string; state: 'REQUEST' | 'ACCEPTED' | 'DECLINED' }> {
    const recipient = await resolveHandleRecipientAndFarm(handle);
    const recipientUserId = recipient?.userId ?? null;
    // A handle that resolves to nobody and a handle that does not exist are
    // the same answer. Telling them apart would say whether a farm has an
    // active owner, which is nobody's business from outside.
    if (!recipientUserId) notThere();
    if (recipientUserId === ctx.userId) {
        throw codedBadRequest('DM_SELF', 'You cannot message yourself.');
    }

    // The block check runs BEFORE anything is written, and its refusal is the
    // same not-found a missing handle gets.
    const blocked = await runInUserContext(ctx, (db) =>
        personBlockExists(db, { aUserId: ctx.userId, bUserId: recipientUserId }),
    );
    if (blocked) notThere();

    // After the block check, so a blocked caller learns nothing new from a
    // membership refusal; before the transaction, for #1191.
    const openerFarmId = await resolveActingFarmId(ctx.userId, tenantSlug);
    // Read here, outside the transaction, for #1191.
    const direct = openerFarmId !== null && (await isFarmVerifiedById(openerFarmId));

    return prisma.$transaction(async (tx) => {
        // SERIALISE opens for this PAIR, then look. Without the lock this was
        // check-then-create: two concurrent opens (a double tap, a retried
        // request) both found nothing and both created a conversation, and a
        // second conversation is a second REQUEST — the one-message rule
        // escaped by opening twice at once.
        //
        // Keyed on the SORTED pair so A→B and B→A contend for the same lock;
        // transaction-scoped, so it is released at COMMIT, after which the
        // waiter's re-read (a fresh READ COMMITTED snapshot per statement)
        // finds the row the first one wrote. No schema change: a unique pair
        // column would have to be backfilled across existing conversations.
        const pairKey = ['dm-pair', ...[ctx.userId, recipientUserId].sort()].join(':');
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${pairKey}))`;

        const existing = await tx.conversationParticipant.findFirst({
            where: {
                userId: ctx.userId,
                conversation: { participants: { some: { userId: recipientUserId } } },
            },
            select: {
                farmTenantId: true,
                conversation: { select: { id: true, state: true, initiatedByUserId: true } },
            },
        });
        if (existing) {
            // REOPENING CHANGES NO RECORDED FARM — the opener's own row is
            // filled only if it is still NULL (first write wins), and the
            // recipient's row is never touched here: opening the same person
            // through a different farm's handle must not relabel what they
            // already said.
            await recordActingFarmOnce(tx, existing.conversation.id, ctx.userId, openerFarmId);
            // Their OWN unanswered request becomes direct once the farm it was
            // sent as is verified. Never a request somebody else opened (that
            // answer is a person's to give), never one that was declined, and
            // never through a farm other than the one the reader was shown.
            if (
                direct
                && existing.conversation.initiatedByUserId === ctx.userId
                && (existing.farmTenantId ?? openerFarmId) === openerFarmId
            ) {
                const { count } = await tx.conversation.updateMany({
                    where: { id: existing.conversation.id, state: 'REQUEST' },
                    data: { state: 'ACCEPTED', openedDirectly: true },
                });
                if (count > 0) return { conversationId: existing.conversation.id, state: 'ACCEPTED' };
            }
            return {
                conversationId: existing.conversation.id,
                state: existing.conversation.state,
            };
        }

        const conversation = await tx.conversation.create({
            data: {
                state: direct ? 'ACCEPTED' : 'REQUEST',
                openedDirectly: direct,
                initiatedByUserId: ctx.userId,
                participants: {
                    create: [
                        { userId: ctx.userId, farmTenantId: openerFarmId },
                        // The farm whose handle was used: that farm's owner is
                        // who this reaches, so it is the farm they answer AS.
                        { userId: recipientUserId, farmTenantId: recipient?.tenantId ?? null },
                    ],
                },
            },
            select: { id: true, state: true },
        });
        logger.info('dm.conversation_opened', {
            component: 'direct-messages',
            conversationId: conversation.id,
        });
        return { conversationId: conversation.id, state: conversation.state };
    });
}

/**
 * Send a message.
 *
 * Privileged, for the reason in the header, so every check the `WITH CHECK`
 * would have made is made here — participation, the request allowance, and the
 * block SQL cannot see — inside one transaction with the `lastMessageAt` stamp
 * the request rule reads.
 *
 * `idempotencyKey` is scoped to the sender by `@@unique([senderUserId,
 * idempotencyKey])`, so a replayed send is one message. A replay returns the
 * EXISTING message rather than an error: the client cannot tell its first
 * attempt from its second, and `outboxHeaders()` exists precisely so the two
 * carry the same key.
 */
export async function sendDirectMessage(
    ctx: UserContext,
    input: {
        conversationId: string;
        body: string;
        idempotencyKey?: string;
        /**
         * Optional link card. Fetched through the per-hop host policy and
         * stored as a SNAPSHOT — see `direct-message-link-cards.ts`.
         */
        linkUrl?: string;
        /**
         * Optional reply target — #2829. Must be a message in the SAME
         * conversation; see the check inside the transaction for why that is
         * verified here as well as by the trigger.
         */
        replyToMessageId?: string;
        /**
         * The farm the sender speaks as, by slug — fills their participant
         * row's farm ONCE if it is still NULL (2026-12-22). Never overwrites.
         */
        tenantSlug?: string;
    },
): Promise<{ messageId: string; createdAt: Date; deduplicated: boolean }> {
    const body = cleanBody(input.body);

    if (input.idempotencyKey) {
        const replay = await prisma.directMessage.findUnique({
            where: {
                senderUserId_idempotencyKey: {
                    senderUserId: ctx.userId,
                    idempotencyKey: input.idempotencyKey,
                },
            },
            select: { id: true, createdAt: true, conversationId: true },
        });
        if (replay) {
            // Scoped to the conversation the caller named, so a key reused
            // across two conversations is a bad request rather than a silent
            // cross-post.
            if (replay.conversationId !== input.conversationId) {
                throw codedBadRequest(
                    'DM_IDEMPOTENCY_KEY_REUSED',
                    'That idempotency key belongs to a different conversation.',
                );
            }
            return { messageId: replay.id, createdAt: replay.createdAt, deduplicated: true };
        }
    }

    // Fetched BEFORE the transaction, and that is not a style choice. An
    // external fetch inside an open transaction holds a pool connection for
    // the duration of a third party's response time — #1191's P0.8 deadlock
    // is what happens when a transaction wants a resource it cannot get, and
    // `PG_POOL_MAX` is 12. A 3-second third-party timeout × 12 concurrent
    // sends would wedge the pool.
    //
    // Best-effort by construction: `fetchLinkCard` returns a card with nothing
    // in it rather than throwing, for every failure except a URL that is not
    // `https:` — which is a bad request and should be one.
    //
    // P11.9: only for somebody ENTITLED to write here. The fetch used to run
    // before any check at all, so any signed-in caller could name a made-up
    // `conversationId` and have this host fetch a URL of their choosing before
    // the 404 — a request reflector from production's address, up to four
    // hops of DNS + fetch per call. The participant + block pre-check is the
    // same privileged read photos and reactions use, and answers with the same
    // not-found; the transaction below still re-checks everything, because a
    // block can land between the two.
    if (input.linkUrl) {
        await assertMayWriteToConversation(ctx, input.conversationId, notThere);
    }
    const card = input.linkUrl ? await fetchLinkCard(input.linkUrl) : null;
    // Outside the transaction (#1191). A slug the caller is not an ACTIVE
    // member of refuses the send, the channel rule: a message must never be
    // attributed to a farm its sender could not speak for.
    const actingFarmId = await resolveActingFarmId(ctx.userId, input.tenantSlug);
    // THE ONE sanitising pass over the card's text (#2874). `fetchLinkCard`
    // trims and caps and deliberately does not sanitise — two passes decode
    // an entity-encoded payload one step closer to markup rather than further
    // from it, and its docblock carries the measurement.
    //
    // Bound to consts so `sanitize-rich-text-coverage` sees the field by name
    // at its write path, which is the form that guard verifies rather than
    // trusts. `|| null` because "they sent only markup" and "there was no
    // title" are the same fact to every reader, and an empty string is a
    // third state nobody wants to handle.
    const linkTitle = card?.title == null ? null : (sanitizePlainText(card.title) || null);
    // ONE LINE, like its sibling: `sanitize-rich-text-coverage`'s
    // `const safe = sanitizePlainText(v)` form is matched per line, so the
    // wrapped version read as no binding at all and the guard said so.
    const linkDescription = card?.description == null ? null : (sanitizePlainText(card.description) || null);

    const sent = await prisma.$transaction(async (tx) => {
        // P11.9 — SERIALISE sends on this conversation before reading
        // `lastMessageAt`. The request rule below is a read-then-write under
        // READ COMMITTED, and this write is privileged, so
        // `direct_message_insert`'s WITH CHECK never runs: without a lock, N
        // concurrent sends from a stranger all read `lastMessageAt` NULL and
        // all commit — "one message until accepted" became "as many as you can
        // fire in parallel", each with its own live frame and push. Holding the
        // row lock makes the second send's read (a NEW statement, so a fresh
        // snapshot) see the first one's stamp. A missing row locks nothing and
        // falls through to the same not-found below.
        await tx.$queryRaw`SELECT 1 FROM "Conversation" WHERE "id" = ${input.conversationId} FOR UPDATE`;
        const conversation = await tx.conversation.findUnique({
            where: { id: input.conversationId },
            select: {
                id: true,
                state: true,
                lastMessageAt: true,
                participants: { select: { userId: true } },
            },
        });
        // Participation is checked here because the privileged client sees
        // every row. Not a participant and not there are the same answer.
        if (!conversation) notThere();
        const members = conversation.participants.map((p) => p.userId);
        if (!members.includes(ctx.userId)) notThere();

        const others = members.filter((m) => m !== ctx.userId);
        if (await blockStandsBetween(tx as PrismaTx, ctx.userId, others)) notThere();

        // THE REQUEST RULE's usecase half. The database half is
        // `direct_message_insert`'s WITH CHECK, which reads the same column.
        if (conversation.state === 'DECLINED') notThere();
        if (conversation.state === 'REQUEST' && conversation.lastMessageAt !== null) {
            throw codedBadRequest(
                'DM_REQUEST_AWAITING_REPLY',
                'You can send one message until this request is accepted.',
            );
        }

        // THE REPLY TARGET, checked here as well as by the trigger (#2829).
        //
        // `direct_message_reply_same_conversation` is the GUARANTEE and it
        // stays: it refuses a cross-conversation target with SQLSTATE 23514
        // whatever writes the row, including a future second writer and a
        // hand-run SQL statement. What it cannot do is produce a usable
        // refusal. MEASURED by deleting this block and running the suite: the
        // client receives Prisma's **`P2039`** — an unrecognised error with no
        // mapping in `@/lib/errors`, so a 500 with nothing a client can show
        // anybody, for a request that is simply wrong.
        //
        // Note which code that is, because the repo's recorded instance of
        // this class is a different one: a trigger refusing a DELETE surfaces
        // as `Foreign key constraint violated on the (not available)`, naming
        // an FK that does not exist. Same lesson in both — a trigger's refusal
        // arrives as something that names no constraint — and the actual code
        // depends on the statement, so measure rather than assume which.
        //
        // So this is the MESSAGE and the trigger is the CONTROL. The check is
        // scoped to the conversation rather than asking whether the target
        // exists, because "a message in another conversation" and "no such
        // message" must be the same answer: anything else is an oracle telling
        // a sender that a message id they guessed is real.
        //
        // A DELETED target is ACCEPTED on purpose. The row survives a soft
        // delete, so the FK and the trigger both hold, and the quoted preview
        // renders «изтрито» from `MessageReplyView.deleted` — refusing instead
        // would make a reply fail because the other party retracted something
        // moments earlier, which reads as a broken composer.
        // AFTER every refusal above, so a refused send records nothing.
        await recordActingFarmOnce(tx, conversation.id, ctx.userId, actingFarmId);

        if (input.replyToMessageId !== undefined) {
            const target = await tx.directMessage.findFirst({
                where: { id: input.replyToMessageId, conversationId: conversation.id },
                select: { id: true },
            });
            if (!target) {
                throw codedBadRequest(
                    'DM_REPLY_TARGET_NOT_FOUND',
                    'That message is not in this conversation.',
                );
            }
        }

        const message = await tx.directMessage.create({
            data: {
                conversationId: conversation.id,
                senderUserId: ctx.userId,
                body,
                ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
                ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
                // The card's text is ALREADY sanitised — `fetchLinkCard` does
                // it, at the usecase layer, because the row is read by the
                // Art 15 export and by SDK consumers and not only by a
                // renderer (C.5). Encryption happens on the way to the column
                // and is a different problem (D.2).
                // SANITISED EXACTLY ONCE, and HERE is that once — `linkTitle`
                // and `linkDescription` above. `fetchLinkCard` trims and caps
                // and does not sanitise (#2874). This comment said "at the
                // boundary in `fetchLinkCard`" until #2854, which is the
                // opposite of what that PR did and of what the code does.
                //
                // It used to sanitise in BOTH places, under a comment saying
                // the second call cost nothing because `sanitizePlainText` is
                // idempotent. That was false when #2874 measured it — each
                // pass decoded one entity level AFTER stripping tags, so a
                // second pass walked an encoded payload one step CLOSER to
                // markup, and on this caller, whose input is chosen by a
                // hostile third party rather than typed by the operator:
                //
                //   `&amp;lt;script&amp;gt;a&amp;lt;/script&amp;gt;`
                //      pass 1 → `&lt;script&gt;a&lt;/script&gt;`   (inert text)
                //      pass 2 → `<script>a</script>`               (STORED markup)
                //
                // So the extra call did not add a protection, it removed one.
                //
                // #2854 fixed the ordering, and the function is idempotent
                // now — it decodes to a FIXED POINT before stripping — so that
                // measurement no longer reproduces and a second call would be
                // merely redundant. One pass is correct either way, which is
                // what #2874 relied on; what changed is the reason. It stays
                // at the WRITE because C.5 puts sanitising at the usecase and
                // `sanitize-rich-text-coverage` verifies the field BY NAME
                // here, which the boundary form cannot get.
                ...(card
                    ? {
                          linkUrl: card.url,
                          linkTitle,
                          linkDescription,
                          linkFetchedAt: card.fetchedAt,
                      }
                    : {}),
            },
            select: { id: true, createdAt: true },
        });

        // Atomic with the insert, which is the whole reason this path is
        // privileged. A stamp that lands outside the transaction leaves a
        // crash window in which a REQUEST admits a second message.
        await stampSentMessage(tx, conversation.id, ctx.userId, message.createdAt);

        return { messageId: message.id, createdAt: message.createdAt, deduplicated: false };
    });

    // ── live delivery to the OTHER party — #2809 ──
    //
    // AFTER the transaction resolves, and directly rather than through
    // `afterCommit`. That helper only defers when a `db-context` scope is
    // open, and this function uses a bare `prisma.$transaction`, which opens
    // none — so `afterCommit` here would fire `void runEffect(...)`
    // un-awaited, which is #1619 verbatim.
    //
    // Published to the RECIPIENTS, never to the sender: the sender already has
    // the message in the response. Addressed per PERSON because a direct
    // conversation has no tenant.
    //
    // The frame carries the CONVERSATION id and nothing else — a handle to
    // refetch under the client's own authorisation. Never the body: it is
    // encrypted at rest, and a channel carrying a farmer's prose would put it
    // through Redis and, via push, through APNs.
    //
    // Best-effort by construction, like every other publish on this bus: the
    // row is committed by the time this runs, a lost event degrades to the
    // client's REST refetch, and `publishPersonEvent` returns void so this
    // cannot become a new unhandled-rejection path.
    //
    // A DEDUPLICATED send publishes nothing, and the EARLY RETURN above is
    // what achieves that — not a check here. There is exactly one
    // `deduplicated: true` in this function and it returns before the
    // transaction, so `sent.deduplicated` is always false by this line.
    //
    // The first draft guarded on it anyway. `Selector teeth`'s equivalent for
    // behaviour — a mutation — showed the guard was dead: forcing it true
    // changed nothing, because the branch is unreachable. A condition that
    // cannot be false reads as a safeguard and is one more thing to keep
    // true.
    //
    // The TEST for it stays, because the property is worth pinning even
    // though this line no longer claims it: it fails if somebody moves this
    // publish above the early return, or adds a second dedup path inside the
    // transaction.
    const recipients = await otherParticipantIds(input.conversationId, ctx.userId);
    for (const userId of recipients) {
        publishPersonEvent(userId, { id: input.conversationId }, sent.createdAt);
    }

    // ── the BACKGROUND PUSH — #2987 PR B, owner ruling 2026-11-13 ──
    //
    // DMs were silent not by decision but because every push transport here is
    // tenant-scoped and a conversation has no farm (P8.1's four tables carry
    // no `tenantId`, because two people may share none). `person-push-send`
    // is the tenantless path, so this is the ruling applied rather than a new
    // product choice: "a direct message is the most push-worthy event in the
    // product — one person wrote to you."
    //
    // AFTER the publish and after the transaction, like the publish itself:
    // `sendDirectMessage` uses a bare `prisma.$transaction`, which opens no
    // `db-context` scope, so `afterCommit` here would fire `void
    // runEffect(...)` un-awaited (#1619). A directly-awaited call is what
    // orders it.
    //
    // Wrapped, because a push is a courtesy on top of a message that is
    // already stored. A failed enqueue must not fail the send — the message is
    // committed, the SSE event is out, and the recipient sees it on their next
    // read either way.
    try {
        // ONE query for the recipients' languages. A conversation is 1:1
        // today (`p8-9-hardening` pins exactly two participant rows per
        // conversation), so this is one row — but it is written as a set read
        // so a group conversation would not silently become a read per person.
        const users = await prisma.user.findMany({
            where: { id: { in: recipients } },
            select: { id: true, uiLanguage: true },
        });
        const languageOf = new Map(users.map((u) => [u.id, u.uiLanguage]));

        for (const userId of recipients) {
            // The RECIPIENT's language. `translateFor` with an explicit locale,
            // never `getTranslations()`, which would resolve the SENDER's
            // request cookie.
            const locale = resolveRecipientLocale(languageOf.get(userId));
            // NO NAME AND NO PROSE, and that is a narrower choice than the
            // channel push makes. A channel's name is platform-seeded
            // reference data, so naming it is the 2026-11-01 ruling's "keep
            // the KEY". The analogue here would be the SENDER's display name
            // — which is personal data about a third party, and an APNs alert
            // body is read by Apple. `DirectMessage.body` is encrypted at
            // rest precisely because a two-party row is nobody else's to
            // read, so putting either in a push payload would undo that at
            // the last hop.
            const pushBody = await translateFor(
                locale,
                'notifications.social.directMessage.pushBody',
            );
            await enqueue('person-push-send', {
                recipientUserId: userId,
                title: await translateFor(
                    locale,
                    'notifications.social.directMessage.title',
                ),
                body: pushBody,
                // P8.4 put the DM screen under
                // `/t/{slug}/exchange/threads/dm/{id}` and ruled out a
                // `/messages` route outright, so the path below is the real
                // one. The `/t/{slug}` half is resolved for the RECIPIENT in
                // `person-push-send` — the client does NOT resolve a bare
                // path, which is exactly what #2932 established.
                farmRelativePath: `/exchange/threads/dm/${input.conversationId}`,
                // Per CONVERSATION: a second message supersedes the first
                // banner rather than stacking one per message, which is what
                // makes a short exchange one notification instead of six.
                collapseKey: `dm-${input.conversationId}`,
                // The subject in PIECES (#3020), so quiet hours holds this
                // push with a destination the 06:00 summary can rebuild. The
                // conversation id, not the message id: a summary opens the
                // thread, and `readConversation` is keyed by conversation —
                // the same reason the SSE frame carries the conversation.
                subject: {
                    kind: 'DIRECT_MESSAGE',
                    conversationId: input.conversationId,
                },
                // P11.2 — the delivery SLO times commit → sent.
                occurredAt: sent.createdAt.toISOString(),
            });
        }
    } catch (err) {
        logger.warn('dm.push_enqueue_failed', {
            component: 'direct-messages',
            conversationId: input.conversationId,
            error: err instanceof Error ? err.message : String(err),
        });
    }

    return sent;
}

/**
 * Everybody in the conversation except the caller.
 *
 * PRIVILEGED, and it has to be: `conversation_participant_select` admits the
 * caller's OWN row only — forced by P8.1's recursion rule, since a policy
 * admitting "every participant of a conversation I am in" must ask that table
 * whether I am in it. So a user-context read here returns exactly one row, the
 * caller's, and the counterparty would never be told anything.
 *
 * It returns IDS ONLY, which is what keeps that privilege narrow: nothing here
 * reads a message, a body or a profile.
 */
async function otherParticipantIds(conversationId: string, selfUserId: string): Promise<string[]> {
    const rows = await prisma.conversationParticipant.findMany({
        where: { conversationId, userId: { not: selfUserId }, leftAt: null },
        select: { userId: true },
        // A direct conversation has two participants. The bound is here
        // because an unbounded `findMany` is an unbounded `findMany` whatever
        // today's data says, and D2's budget scans repositories only — this is
        // a usecase, which is the gap #2820 was filed for.
        take: 10,
    });
    return rows.map((r) => r.userId);
}

/**
 * Accept or decline a request.
 *
 * Privileged, because `Conversation` has no `app_user` UPDATE arm and must not
 * get one: the arm would let the person who OPENED a request accept it
 * themselves.
 *
 * Only the other party may answer, and the refusal is the usual not-found.
 * A decision is final — a DECLINED conversation keeps its row precisely so the
 * same person cannot re-open the same request.
 */
export async function respondToConversation(
    ctx: UserContext,
    conversationId: string,
    decision: 'ACCEPT' | 'DECLINE',
): Promise<{ state: 'ACCEPTED' | 'DECLINED' }> {
    // The same visibility predicate the timeline uses, BEFORE the transaction:
    // a requester who blocked the recipient has hidden the request from them,
    // so answering it must be the not-found reading it is.
    await assertMaySeeConversation(ctx, conversationId, notThere);
    const answered = await prisma.$transaction(async (tx) => {
        const conversation = await tx.conversation.findUnique({
            where: { id: conversationId },
            select: {
                id: true,
                state: true,
                initiatedByUserId: true,
                openedDirectly: true,
                participants: { select: { userId: true, lastReadAt: true } },
            },
        });
        if (!conversation) notThere();
        const members = conversation.participants.map((p) => p.userId);
        if (!members.includes(ctx.userId)) notThere();
        // The opener cannot answer their own request.
        if (conversation.initiatedByUserId === ctx.userId) notThere();
        // The request may have become direct (OD13) while it was on their
        // screen. A no given before they ever wrote is still a no.
        const stillTheirs = decision === 'DECLINE'
            && conversation.state === 'ACCEPTED'
            && conversation.openedDirectly
            && !(await tx.directMessage.findFirst({
                where: { conversationId, senderUserId: ctx.userId },
                select: { id: true },
            }));
        if (conversation.state !== 'REQUEST' && !stillTheirs) {
            throw codedBadRequest(
                'DM_REQUEST_ALREADY_ANSWERED',
                'This request has already been answered.',
            );
        }

        const state = decision === 'ACCEPT' ? 'ACCEPTED' : 'DECLINED';
        await tx.conversation.update({ where: { id: conversation.id }, data: { state } });
        return {
            state,
            readUpTo: conversation.participants.find((p) => p.userId === ctx.userId)?.lastReadAt ?? null,
        } as const;
    });
    // What they read while it was a request counts as seen from the moment they
    // accept, and not before: nothing was recorded while it waited.
    if (answered.state === 'ACCEPTED' && answered.readUpTo) {
        const upTo = answered.readUpTo;
        try {
            if (await mayRecordReceipt(ctx, conversationId)) {
                await runInUserContext(ctx, (db) =>
                    writeReceipt(db, ctx, conversationId, { after: null, upTo }, new Date()));
            }
        } catch (err) {
            // The answer has been given and stands. What is lost is one
            // «Видяно», and it is said here because nothing asks for it again.
            logger.error('dm.receipt_not_recorded', {
                component: 'direct-messages',
                conversationId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
    return { state: answered.state };
}

/**
 * Read one conversation and its messages.
 *
 * User context, so RLS is the control: a non-participant's `SELECT` returns
 * nothing and the empty result becomes the not-found. The caller's own
 * participant row is the only one visible — see the model docblock on why that
 * narrowness is forced — so the counterparty comes from the privileged
 * participant read in `assertMaySeeConversation`, the predicate every other
 * read path shares. It was derived from the message SENDERS until P11.9, which
 * missed a counterparty who had never written.
 *
 * A DECLINED conversation is a not-found to the person who OPENED it: the
 * decision was final, the inbox already hides the row, and the send path
 * already answers not-found — so the timeline was the one place a declined
 * requester could still read on.
 *
 * A soft-deleted message keeps its place with a null body. Removing it from
 * the list would renumber the conversation under the other party.
 */
export async function readConversation(
    ctx: UserContext,
    conversationId: string,
    options: { limit?: number; before?: string | null } = {},
): Promise<ConversationView> {
    // The blocked party loses SIGHT of the conversation, one-directionally —
    // the blocker keeps their history. Outside the user-context transaction,
    // because the participant read is privileged (#1191).
    await assertMaySeeConversation(ctx, conversationId, notThere);
    // AFTER the visibility check and outside the transaction — see
    // `resolveConversationIdentities`.
    const people = (await resolveConversationIdentities([conversationId])).get(conversationId);
    const readReceipt = await readReceiptFor(ctx.userId, conversationId);
    return runInUserContext(ctx, async (db) => {
        const conversation = await db.conversation.findUnique({
            where: { id: conversationId },
            select: { id: true, state: true, initiatedByUserId: true, lastMessageAt: true },
        });
        if (!conversation) notThere();
        if (conversation.state === 'DECLINED' && conversation.initiatedByUserId === ctx.userId) {
            notThere();
        }

        const mine = await db.conversationParticipant.findFirst({
            where: { conversationId, userId: ctx.userId },
            select: { lastReadAt: true },
        });

        // `Number.isFinite`, not `??`: NaN is neither null nor undefined, and
        // `take: NaN` is a Prisma 500. The same choke point every paged read
        // in this layer carries.
        const requested = Number.isFinite(options.limit)
            ? (options.limit as number)
            : DM_MESSAGE_PAGE_SIZE;
        const limit = Math.min(Math.max(requested, 1), DM_MESSAGE_PAGE_SIZE);

        const before = options.before ?? null;
        const cursor = decodeCursor(before);
        if (before && !cursor) {
            // Refused rather than treated as "from the top". Silently
            // restarting a backwards scroll duplicates the page a client
            // already has, which reads as a render bug.
            throw codedBadRequest('INVALID_CURSOR', 'That cursor is not readable.');
        }

        // Fetched NEWEST-first, because a chat opens at the bottom and reads
        // backwards; reversed below so the page is in display order. `id` is
        // in the order and is not decoration — `createdAt` alone is not a
        // total order, so two messages sharing a timestamp straddle the page
        // boundary and one is dropped while the other repeats.
        const rows = await db.directMessage.findMany({
            where: {
                ...(cursor ? keysetBefore(cursor, 'createdAt') : {}),
                conversationId,
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            select: {
                id: true,
                senderUserId: true,
                body: true,
                createdAt: true,
                editedAt: true,
                deletedAt: true,
                reactions: { select: { userId: true, emoji: true } },
                // `attachmentKey` is read only to decide PRESENCE; it is not
                // returned. See `MessageAttachmentView`.
                attachmentKey: true,
                attachmentMime: true,
                attachmentBytes: true,
                attachmentSha256: true,
                linkUrl: true,
                linkTitle: true,
                linkDescription: true,
                linkFetchedAt: true,
                // ONE nested relation read for the whole page, not one per
                // row: Prisma resolves `replyTo` with a single extra query
                // keyed on the collected ids, so this is the `findMany({ id:
                // { in: [...] } })` shape D1 prescribes rather than the N+1 it
                // forbids. `body` is selected and then WITHHELD when the
                // target is deleted — see the mapping below.
                replyTo: {
                    select: {
                        id: true,
                        senderUserId: true,
                        body: true,
                        deletedAt: true,
                    },
                },
            },
        });

        const hasOlder = rows.length > limit;
        const pageNewestFirst = hasOlder ? rows.slice(0, limit) : rows;
        const oldestOnPage = pageNewestFirst.at(-1) ?? null;
        const messages = [...pageNewestFirst].reverse();

        return {
            id: conversation.id,
            state: conversation.state,
            initiatedByUserId: conversation.initiatedByUserId,
            counterparty: counterpartyOf(people, ctx.userId, conversation.initiatedByUserId),
            lastMessageAt: conversation.lastMessageAt,
            lastReadAt: mine?.lastReadAt ?? null,
            readReceipt,
            olderCursor:
                hasOlder && oldestOnPage
                    ? encodeCursor({ at: oldestOnPage.createdAt, id: oldestOnPage.id })
                    : null,
            hasOlder,
            messages: messages.map((m) => ({
                id: m.id,
                senderUserId: m.senderUserId,
                sender: identityOf(people?.get(m.senderUserId)),
                body: m.deletedAt ? null : m.body,
                createdAt: m.createdAt,
                editedAt: m.editedAt,
                deletedAt: m.deletedAt,
                reactions: m.reactions,
                // `deletedAt` is checked here as well as in the delete, which
                // clears both sets of columns. Belt and braces in the cheap
                // direction: a row that somehow kept its card must not serve
                // it back, and the test for a retraction asserts the PAYLOAD
                // rather than the columns for that reason.
                attachment:
                    m.deletedAt || !m.attachmentKey
                        ? null
                        : {
                            mime: m.attachmentMime,
                            bytes: m.attachmentBytes,
                            sha256: m.attachmentSha256,
                        },
                linkCard:
                    m.deletedAt || !m.linkUrl
                        ? null
                        : {
                            url: m.linkUrl,
                            title: m.linkTitle,
                            description: m.linkDescription,
                            fetchedAt: m.linkFetchedAt,
                        },
                // The TARGET's own `deletedAt` governs the quote, not this
                // message's. A reply survives the retraction of what it quotes
                // — that is the common case, and the whole reason `deleted` is
                // a field rather than inferred from a null body, which a
                // photo-only message also has.
                //
                // `|| null` on the body for the reason the link card's title
                // carries it: `deleteDirectMessage` writes `''` to destroy the
                // plaintext while keeping the row, so a retracted target's
                // column holds an empty string, and an empty quote is a third
                // state nobody wants to render.
                replyTo: m.replyTo
                    ? {
                        id: m.replyTo.id,
                        senderUserId: m.replyTo.senderUserId,
                        body: m.replyTo.deletedAt ? null : (m.replyTo.body || null),
                        deleted: m.replyTo.deletedAt !== null,
                    }
                    : null,
            })),
        };
    });
}

/**
 * Edit your own message.
 *
 * User context: `direct_message_update`'s `USING` is
 * `senderUserId = app.user_id`, so somebody else's message updates ZERO rows
 * and returns normally — the silent shape. The count is therefore the answer,
 * and zero becomes the not-found.
 */
export async function editDirectMessage(
    ctx: UserContext,
    messageId: string,
    rawBody: string,
): Promise<void> {
    const body = cleanBody(rawBody);
    // A blocked author must not rewrite what the blocker can still read
    // (#3202), and nobody edits inside a request that is not accepted.
    await assertMayAmendMessage(ctx, messageId);
    const count = await runInUserContext(ctx, async (db) => {
        const { count: n } = await db.directMessage.updateMany({
            // `deletedAt: null` so editing a deleted message is a not-found
            // rather than a resurrection with new text.
            where: { id: messageId, deletedAt: null },
            data: { body, editedAt: new Date() },
        });
        return n;
    });
    if (count === 0) messageNotThere();
}

/**
 * Delete your own message — SOFT, because the conversation is two people's
 * record and P5.3 needs a deleted message to say so (a deleted message is not
 * reportable, and its snapshot would be an empty body indistinguishable from a
 * capture failure).
 */
export async function deleteDirectMessage(ctx: UserContext, messageId: string): Promise<void> {
    // Read the key BEFORE the update clears it, so the object can be removed
    // afterwards. Under user context, so a non-participant reads nothing and
    // the update below then affects zero rows — the refusal stays the
    // database's.
    const existing = await runInUserContext(ctx, async (db) =>
        db.directMessage.findUnique({
            where: { id: messageId },
            select: { attachmentKey: true },
        }),
    );

    const count = await runInUserContext(ctx, async (db) => {
        const { count: n } = await db.directMessage.updateMany({
            where: { id: messageId, deletedAt: null },
            // `body: ''` destroys the plaintext while keeping the row. The
            // attachment columns go in the SAME statement, and P8.6's schema
            // stage shaped the CHECK (`deletedAt IS NOT NULL OR body IS NOT
            // NULL OR attachmentKey IS NOT NULL`) with its `deletedAt` arm
            // precisely so this clearing is PERMITTED: a retracted photo-only
            // message has nothing left, and without that arm the database
            // would refuse the update and the DELETION would fail rather than
            // the photograph stopping.
            data: {
                deletedAt: new Date(),
                body: '',
                attachmentKey: null,
                attachmentMime: null,
                attachmentBytes: null,
                attachmentSha256: null,
                // The link card goes with it. A retracted message keeping its
                // card would still show what was shared, which is the
                // disclosure the retraction is for — and the CHECK's
                // `deletedAt` arm is what permits a row with nothing left.
                linkUrl: null,
                linkTitle: null,
                linkDescription: null,
                linkFetchedAt: null,
            },
        });
        return n;
    });
    if (count === 0) messageNotThere();

    // The stored OBJECT is removed AFTER the row, and best-effort.
    //
    // Order matters: the row no longer resolves a key, and `readDirectPhoto`
    // only ever reaches an object through a row — so the photograph has
    // already stopped being servable. A failed object delete therefore leaves
    // unreachable garbage rather than a readable photo. Throwing here would
    // turn a successful retraction into an error the caller retries, and the
    // retry would find the message already deleted.
    if (existing?.attachmentKey) {
        try {
            await getStorageProvider().delete(existing.attachmentKey);
        } catch (err) {
            logger.warn('dm.photo_object_delete_failed', {
                component: 'direct-messages',
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }
}

/**
 * Move your read cursor.
 *
 * Forward only. A cursor that could move BACKWARDS would let a client
 * un-read a conversation and re-trigger whatever P8.5's inbox counts, and
 * nothing needs it: «Нови съобщения» is computed from the cursor, so the
 * client that wants to re-show the divider re-renders rather than rewinding
 * the server.
 *
 * It also records «Видяно» (OD19, #3859), when a message from the other person
 * is passed for the first time. A second visit to the same messages records
 * nothing, so the other person never learns when somebody was merely here. The
 * time is the server's: the caller's instant only says WHICH messages were
 * seen, because a phone's clock may be wrong.
 */
export async function markConversationRead(
    ctx: UserContext,
    conversationId: string,
    requestedAt: Date,
): Promise<void> {
    // Never a cursor in the FUTURE (#3194). The instant is the client's, and
    // the cursor is forward-only and compared with each message's server
    // timestamp — so a phone whose clock ran ahead stored a cursor nothing
    // could ever move back, and every later message read as already read, on
    // every device. Clamped to the server's now, which is also the latest
    // instant at which anything can truthfully have been read.
    const now = new Date();
    const at = requestedAt.getTime() > now.getTime() ? now : requestedAt;
    // Asked before anything is written, and the receipt is written with the
    // cursor: once the cursor has passed a message, no later call records it. A
    // fault on either side leaves both as they were, and the client asks again.
    const receipts = await mayRecordReceipt(ctx, conversationId);
    const count = await runInUserContext(ctx, async (db) => {
        const mine = await db.conversationParticipant.findFirst({
            where: { conversationId, userId: ctx.userId },
            select: { lastReadAt: true },
        });
        const { count: n } = await db.conversationParticipant.updateMany({
            where: {
                conversationId,
                userId: ctx.userId,
                OR: [{ lastReadAt: null }, { lastReadAt: { lt: at } }],
            },
            data: { lastReadAt: at },
        });
        if (receipts) {
            await writeReceipt(db, ctx, conversationId, { after: mine?.lastReadAt ?? null, upTo: at }, now);
        }
        return n;
    });
    // Zero is not an error: the cursor was already at or past `at`. A 404 here
    // would make a client that double-tapped look broken.
    if (count === 0) {
        logger.debug('dm.read_cursor_not_moved', { component: 'direct-messages' });
    }
}

/** Whether reading is told to the other person at all. Privileged, so outside any transaction (#1191). */
async function mayRecordReceipt(ctx: UserContext, conversationId: string): Promise<boolean> {
    const conversation = await prisma.conversation.findUnique({
        where: { id: conversationId },
        select: { state: true, participants: { select: { userId: true } } },
    });
    if (!conversation) return false;
    return receiptsShared(conversation.state, ctx.userId, conversation.participants.map((p) => p.userId));
}

/**
 * The «Видяно» half of {@link markConversationRead}. Under the caller's own
 * context, so the policies decide whose messages are read and whose row is
 * written.
 *
 * `after` is where the reader's cursor stood. A message it had already passed
 * was read some other time: before receipts existed, or with the switch off.
 * Stamping it now would be false, and would tell when they came back.
 */
async function writeReceipt(
    db: PrismaTx,
    ctx: UserContext,
    conversationId: string,
    read: { after: Date | null; upTo: Date },
    now: Date,
): Promise<void> {
    const newest = await db.directMessage.findFirst({
        where: {
            conversationId, senderUserId: { not: ctx.userId }, deletedAt: null,
            createdAt: { lte: read.upTo, ...(read.after ? { gt: read.after } : {}) },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { createdAt: true },
    });
    if (!newest) return;
    await db.conversationParticipant.updateMany({
        where: {
            conversationId,
            userId: ctx.userId,
            OR: [{ receiptThroughAt: null }, { receiptThroughAt: { lt: newest.createdAt } }],
        },
        data: { receiptThroughAt: newest.createdAt, receiptAt: now },
    });
}

/**
 * Add a reaction. Idempotent — `@@unique([messageId, userId, emoji])` means
 * pressing the same one twice is one row.
 *
 * The emoji is NOT free text, and the cap is the enforcement. A reaction is
 * delivered by push, and `push-payload-carries-no-free-text` (#1999) exists
 * because a task assignment put a farmer's own prose into `aps.alert.body`,
 * which Apple reads.
 */
export async function addReaction(
    ctx: UserContext,
    messageId: string,
    emoji: string,
): Promise<void> {
    const value = sanitizePlainText(emoji);
    if (!value) throw codedBadRequest('DM_REACTION_REQUIRED', 'A reaction cannot be empty.');
    if (value.length > DM_MAX_EMOJI_LENGTH) {
        throw codedBadRequest('DM_REACTION_TOO_LONG', 'That is not a reaction.');
    }
    // A reaction is up to 16 characters of text the other party sees (#3202),
    // so it waits for the request to be accepted like an edit does.
    await assertMayAmendMessage(ctx, messageId);

    await runInUserContext(ctx, async (db) => {
        // Serialise this person's reactions on this message, so two concurrent
        // adds cannot both read nine and both insert past the cap. Transaction-
        // scoped and keyed on the (message, person) pair — the house shape
        // (`task.ts`, `journal.ts`), released at COMMIT.
        await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`dm-reaction:${messageId}:${ctx.userId}`}))`;
        const mine = await db.messageReaction.findMany({
            where: { messageId, userId: ctx.userId },
            select: { emoji: true },
            take: DM_MAX_REACTIONS_PER_MESSAGE + 1,
        });
        // Re-adding one you already have is the idempotent case, cap or not.
        if (mine.some((r) => r.emoji === value)) return;
        if (mine.length >= DM_MAX_REACTIONS_PER_MESSAGE) {
            throw codedBadRequest(
                'DM_REACTION_LIMIT',
                'You have reached the reaction limit on this message.',
            );
        }
        try {
            await db.messageReaction.create({
                data: { messageId, userId: ctx.userId, emoji: value },
            });
        } catch (err) {
            // A unique violation is the idempotent case. Anything else is the
            // policy refusing a message the caller cannot see, which is a
            // not-found.
            if ((err as { code?: string }).code === 'P2002') return;
            messageNotThere();
        }
    });
}

/** Remove your own reaction. Somebody else's removes zero rows — the silent shape. */
export async function removeReaction(
    ctx: UserContext,
    messageId: string,
    emoji: string,
): Promise<void> {
    const value = sanitizePlainText(emoji);
    if (!value) throw codedBadRequest('DM_REACTION_REQUIRED', 'A reaction cannot be empty.');
    const count = await runInUserContext(ctx, async (db) => {
        const { count: n } = await db.messageReaction.deleteMany({
            where: { messageId, userId: ctx.userId, emoji: value },
        });
        return n;
    });
    if (count === 0) messageNotThere();
}
