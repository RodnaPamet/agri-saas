/**
 * Messaging between the two parties to an exchange listing.
 *
 * ## Why this is not a chat system
 *
 * The obvious build is Conversation + Participant with access by membership,
 * which is what a general chat product gives you. That is the right shape when
 * the party set is OPEN. Here it is closed and known: a listing has exactly one
 * seller tenant, and a thread is opened by exactly one inquirer tenant.
 *
 * So there are two parties, no participant table, and no `tenantId` on the
 * rows — neither party owns a thread, which is the entire point. Visibility
 * comes from `exchange_thread_party_isolation`, the same policy shape
 * `ExchangeInquiry` has used in production since 2026-07.
 *
 * ## Persist, never publish from here
 *
 * There is no broker and no socket. Postgres is the source of truth and
 * delivery is a separate concern, deliberately: publish-then-persist looks
 * equivalent and is not — the message flashes up in both clients, the write
 * then fails, and it is gone on refresh. Users saw it; it does not exist.
 *
 * Nothing here needs to change when a transport is added. That is what makes
 * the split worth having on day one rather than day sixty.
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertCanWrite } from '../policies/common';
import { logEvent } from '../events/audit';
import { runInTenantContext, withTenantDb, type PrismaTx } from '@/lib/db-context';
import { afterCommit } from '@/lib/db/after-commit';
import { takeExchangeEmail } from '@/app-layer/notifications/exchange-email-limit';
import { enqueueEmail } from '../notifications/enqueue';
import { queueExchangeMessagePushes, type ExchangePushRecipient } from '../notifications/exchange-message-push';
import { encodeCursor, decodeCursor, keysetBefore } from '@/lib/exchange/cursor';
import { isUniqueViolation } from '@/lib/errors/prisma';
import { translateFor } from '@/lib/i18n/server-messages';
import { publishNotificationEvent, type NotificationEvent } from '@/lib/notifications/notification-bus';
import { isLocale } from '@/lib/i18n/locales';
import { RECIPIENT_FALLBACK_LOCALE } from '@/lib/email/recipient-locale';
import { logger } from '@/lib/observability/logger';
import { codedBadRequest, codedForbidden, codedNotFound, internal } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import {
    personBlockExists,
    amIBlockedByAnyOf,
    whoHasBlockedMe,
} from '@/app-layer/usecases/person-blocks';

/**
 * A message body longer than this is a document, not a message.
 *
 * EXPORTED so the OpenAPI spec can be pinned to it rather than restating it.
 * The two drifted — the spec said 8000, exactly 2x — and a client trusting the
 * document sent 6000 characters and was refused with a code the document did
 * not list (#1391). `tests/contracts/exchange-body-bound.test.ts` now fails if
 * they diverge again.
 */
export const MAX_BODY_LENGTH = 4000;
/** One page of scrollback. */
const DEFAULT_PAGE_SIZE = 100;

export interface ExchangeMessageView {
    id: string;
    senderTenantId: string;
    /** True when the CALLER sent it — clients should not compare tenant ids. */
    mine: boolean;
    /** Opaque id of the sender. Lets a client label a colleague's bubble. */
    senderUserId: string;
    /**
     * Who sent it, by name (#1348). Null when the user row has no name set.
     *
     * Resolved for EVERY sender in the thread, which is the owner's ruling: a
     * seller now sees several threads from one farm (threads went per-person in
     * #1323) and had no way to tell them apart. I recommended an anonymous
     * per-thread label and the owner chose the name — the trade is recorded on
     * #1348.
     *
     * It is consistent with what users are already told: the privacy notice
     * says an offer request "carries your name and your message to that
     * supplier", and opening an exchange thread is the same deliberate
     * outbound contact. The contact-reveal gate still earns its keep — it
     * gates PHONE and EMAIL, the means of reaching someone OFF-platform, which
     * is a different disclosure from naming who you are already talking to.
     */
    senderName: string | null;
    /** Sent by someone else at the caller's own farm (#1298). */
    fromMyFarm: boolean;
    body: string | null;
    /** A tombstone keeps the message's place; `body` is null when deleted. */
    deleted: boolean;
    createdAt: Date;
}

export interface ExchangeThreadView {
    id: string;
    listingId: string;
    listingCommodity: string;
    /** Which side the CALLER is. Decides whose read pointer moves. */
    role: 'seller' | 'inquirer';
    lastMessageAt: Date;
    closed: boolean;
    unreadCount: number;
    /** Opaque position of the next OLDER page, or null at the start of the thread. */
    olderCursor: string | null;
    messages: ExchangeMessageView[];
    /**
     * The other party cannot answer at the moment, so the composer is closed
     * (#2755). Deliberately says NOTHING about why — see `requireParty`.
     */
    counterpartyUnavailable: boolean;
}

/**
 * Has this farm been deleted (`Tenant.deletedAt`)?
 *
 * Nobody can open a deleted farm, so nobody there can answer. Read on the
 * CALLER'S transaction (#1191), by primary key; `Tenant` carries no RLS. A
 * missing row reads as NOT deleted, the direction `requireParty` takes for a
 * missing person. Restoring the farm re-opens its threads on the next read.
 *
 * Exported for `createInquiry`, the other way a buyer reaches a seller.
 */
export async function isFarmDeleted(db: PrismaTx, tenantId: string): Promise<boolean> {
    const farm = await db.tenant.findUnique({ where: { id: tenantId }, select: { deletedAt: true } });
    return Boolean(farm?.deletedAt);
}

/**
 * Resolve the caller's side of a thread, or refuse.
 *
 * RLS already prevents a third tenant reading the row, so this is not the
 * security boundary — it is how the code knows WHICH party is asking, which
 * decides whose read pointer moves and what `mine` means. Belt and braces: a
 * `notFound` here rather than a crash if the policy ever changes underneath.
 */
async function requireParty(db: PrismaTx, ctx: RequestContext, threadId: string) {
    const thread = await db.exchangeThread.findFirst({
        where: { id: threadId },
        select: {
            id: true,
            listingId: true,
            inquirerTenantId: true,
            inquirerUserId: true,
            lastMessageAt: true,
            closedAt: true,
            listing: {
                select: { sellerTenantId: true, sellerUserId: true, commodity: true },
            },
            // The CALLER's own pointer, not their side's. At most one row, by
            // the `(threadId, userId)` unique; RLS on `ExchangeThreadRead`
            // restricts it to the caller anyway, so this filter is defence in
            // depth rather than the gate.
            reads: { where: { userId: ctx.userId }, select: { lastReadAt: true }, take: 1 },
        },
    });
    if (!thread) throw codedNotFound('THREAD_NOT_FOUND', 'That conversation was not found.');

    // Which SIDE — still a farm question, because the block check and the
    // notification fan-out are farm-scoped.
    const isInquirer = thread.inquirerTenantId === ctx.tenantId;
    const isSeller = thread.listing.sellerTenantId === ctx.tenantId;
    if (!isInquirer && !isSeller) {
        // Unreachable while the policy holds — asserted rather than assumed.
        throw codedForbidden('THREAD_NOT_A_PARTY', 'You are not a party to that conversation.');
    }

    // P5.2b — a PERSON block hides the conversation from the blocked party
    // (owner ruling 2026-10-10). Placed here because `requireParty` is the
    // choke point every read and write on a thread reaches — `get`, `send`,
    // `close`, `markRead` and both exchange-block calls — so one check covers
    // them instead of five that can drift apart.
    //
    // It throws the SAME `THREAD_NOT_FOUND` as the missing-thread case above,
    // deliberately: identical code, message and status. That is what makes the
    // block silent, and it is why the refusal is here rather than expressed as
    // its own error — a distinguishable code would tell the blocked party
    // exactly what a message would.
    //
    // ONE-directional, unlike the contact check: the blocked party loses
    // sight of the thread, the BLOCKER keeps their history. The candidates are
    // both named people on the thread, and `amIBlockedByAnyOf` drops the
    // self-pair, so this runs without caring which side the caller is.
    //
    // A consequence worth knowing: a blocked seller also loses their
    // `ExchangeBlock` controls on this thread, because those go through here
    // too. That is consistent — the person who blocked them has already
    // stopped contact — and the blocker can always lift their own UserBlock,
    // which does not come through this function.
    if (await amIBlockedByAnyOf(db, ctx.userId, [
        thread.inquirerUserId,
        thread.listing.sellerUserId,
    ])) {
        throw codedNotFound('THREAD_NOT_FOUND', 'That conversation was not found.');
    }

    // #1298 — and WHICH PERSON. The principal opened it (buyer side) or
    // created the listing (seller side); an OWNER/ADMIN of that farm is in the
    // audience too, so the farm can still answer when the principal is away.
    // RLS already refuses a non-audience colleague — they get
    // THREAD_NOT_FOUND from the `findFirst` above, which is the 404 the
    // contract promises. This only resolves WHICH audience member is asking,
    // because that decides whose pointer moves and what `mine` means.
    const principalUserId = isInquirer ? thread.inquirerUserId : thread.listing.sellerUserId;

    /*
     * #2755 — the OTHER party cannot answer, and the caller is told so
     * NEUTRALLY.
     *
     * Owner ruling 2026-11-16. The grace-period freeze (#1655) refuses the
     * leaving person at the mutation choke point, so until this landed a
     * counterparty mid-negotiation sent into silence for up to thirty days
     * with no explanation — the #1325 shape, and the gap CLAUDE.md named and
     * then tracked nowhere.
     *
     * ## It says nothing about WHY, and cannot
     *
     * The flag is one boolean and the copy is «Другата страна не може да
     * отговаря в момента». A pending erasure is the person's own business and
     * they did not consent to its disclosure; naming it would also tell a
     * third party about a SUSPENSION or a TERMINATION (#1619, #3851), or
     * that a whole FARM was deleted. One
     * neutral state covering every cause is the privacy
     * property, not a vagueness to tidy up later.
     *
     * ## Why it is COMPUTED and stores nothing
     *
     * Read from the person's own row per request, so cancelling the erasure
     * or lifting the suspension un-freezes the thread on the very next read with nothing to restore —
     * the reasoning #1325 used to refuse a sweep, and the reason this needs no
     * `suppressedFor*` column. Suppression columns exist where something must
     * be put BACK; here nothing was taken away.
     *
     * ## Read on the CALLER'S transaction, never through `isDeletionPending`
     *
     * That helper reads the GLOBAL client, and a global-client read inside an
     * open transaction wants a second pool connection — #1191's P0.8 deadlock
     * at `PG_POOL_MAX`. So this is `db.user`, one connection, and it forgoes
     * the helper's Redis cache deliberately: a cache hit is worth less than
     * not deadlocking, and `User` carries no RLS (no policy, no FORCE) so the
     * row is readable here rather than silently empty.
     *
     * Two extra indexed reads per thread read or write, including `markRead`:
     * the other person, and the other farm.
     * Paid here rather than at the two call sites that need it, because
     * `requireParty` is why the read and the write cannot disagree about who
     * may speak — two spellings of one rule is #1664.
     */
    const counterpartyUserId = isInquirer ? thread.listing.sellerUserId : thread.inquirerUserId;
    const counterparty = await db.user.findUnique({
        where: { id: counterpartyUserId },
        // `suspendedAt` since #3851 (OD73): a suspended person cannot answer
        // either, and lifting it re-opens the thread on the next read.
        select: { deletionRequestedAt: true, suspendedAt: true },
    });
    // The other FARM, the seller's for a buyer and the buyer's for a seller. The
    // person may be in good standing while the farm they wrote for is deleted.
    const counterpartyTenantId = isInquirer ? thread.listing.sellerTenantId : thread.inquirerTenantId;
    const counterpartyFarmDeleted = await isFarmDeleted(db, counterpartyTenantId);

    return {
        thread,
        role: (isInquirer ? 'inquirer' : 'seller') as 'inquirer' | 'seller',
        isPrincipal: principalUserId === ctx.userId,
        principalUserId,
        /** The caller's OWN pointer, or null if they have never read it. */
        myLastReadAt: thread.reads[0]?.lastReadAt ?? null,
        /** The person on the other side. Never the caller, even on a self-thread. */
        counterpartyUserId,
        /**
         * The other party cannot answer. A missing row reads as AVAILABLE, the
         * same direction `isDeletionPending` takes for an absent user: an
         * erased account meets the refusals its caller already handles, and
         * freezing a thread because a lookup found nothing would be the one
         * fail direction that costs a live negotiation.
         */
        counterpartyUnavailable: Boolean(
            counterparty?.deletionRequestedAt || counterparty?.suspendedAt || counterpartyFarmDeleted,
        ),
    };
}


/**
 * Move the CALLER's read pointer, monotonically.
 *
 * One row per (thread, person) — `ExchangeThreadRead` replaces the two columns
 * on `ExchangeThread`, whose docblock justified them with "the party set is
 * fixed at two". #1298 falsified that: the audience is the principal plus
 * either farm's OWNER/ADMIN, so the set is neither fixed nor two.
 *
 * MONOTONIC via the `update` arm's guard, for the reason the columns were: a
 * second tab answering late must not rewind the pointer and resurrect messages
 * the person has already read. An `upsert` cannot express "only if greater", so
 * the guard lives in a conditional `updateMany` — which also makes the write
 * idempotent under the concurrent drains this repo already has.
 *
 * Shared because TWO paths move a pointer — an explicit read, and sending a
 * reply — and two copies of a monotonicity rule is one copy too many.
 */
async function markReadFor(
    db: PrismaTx,
    ctx: RequestContext,
    threadId: string,
    at: Date,
): Promise<void> {
    const moved = await db.exchangeThreadRead.updateMany({
        where: { threadId, userId: ctx.userId, lastReadAt: { lt: at } },
        data: { lastReadAt: at },
    });
    if (moved.count > 0) return;

    // No row yet, or the stored pointer is already at/ahead of `at`. Creating
    // is the first case; the unique on (threadId, userId) makes the race with
    // another tab safe to swallow, because the loser's value is not newer.
    try {
        await db.exchangeThreadRead.create({
            data: { threadId, userId: ctx.userId, tenantId: ctx.tenantId, lastReadAt: at },
        });
    } catch {
        /* A row appeared between the update and the create; it is not older. */
    }
}

/**
 * Has the seller FARM blocked this PERSON?
 *
 * Readable from EITHER side. The SELECT policy on `ExchangeBlock` is
 * deliberately wide enough for the blocked person to see the row naming them,
 * because this predicate runs inside THEIR request — a row they cannot see
 * cannot refuse them, and the refusal would silently never fire. Everything
 * that CHANGES a block is the seller's alone, enforced by separate per-command
 * policies rather than one USING clause.
 *
 * ## The argument is an OBJECT, and that is the fix for #1403
 *
 * #1397 moved the column from `blockedTenantId` to `blockedUserId` and the
 * rename stopped at this function body. The signature was
 * `(db, sellerTenantId: string, inquirerUserId: string)` — two positional
 * strings, ids of DIFFERENT KINDS — so all three callers went on passing a
 * TENANT id into the person parameter and kept compiling. A tenant id matched
 * against a column holding only user ids never hits, so every block written
 * after that migration did nothing: a seller got a correctly-stored row, no
 * enforcement, and `blocked: false` on every thread, which reads exactly like
 * the block was never saved.
 *
 * Naming the fields at each call site is what makes the next such rename
 * visible where it has to be read, without the ceremony of branded id types.
 * Do not collapse this back to positional parameters.
 *
 * Exported for `createInquiry` (`exchange.ts`), the other way a buyer reaches a
 * seller. One predicate for both, so the two cannot disagree about who is
 * refused.
 */
export async function isBlocked(
    db: PrismaTx,
    where: { sellerTenantId: string; blockedUserId: string },
): Promise<boolean> {
    // Keyed on the PERSON since #1314. A colleague of a blocked buyer is NOT
    // blocked — that is the ruling, and the evasion it allows (ask a colleague
    // to send) is a known, accepted cost rather than an oversight.
    const row = await db.exchangeBlock.findFirst({
        where: { sellerTenantId: where.sellerTenantId, blockedUserId: where.blockedUserId },
        select: { id: true },
    });
    return row !== null;
}

/**
 * `UserBlock` — the PERSON↔PERSON block (P5.2b, #1593). Two predicates, not
 * one, because contact and visibility are deliberately NOT symmetric.
 *
 * `UserBlock` is additional to `ExchangeBlock`, never a replacement (#1553
 * DECISION 2): a seller TENANT refusing a person is commercial, a person
 * refusing a person is social, and collapsing them would silently un-block
 * every person already blocked on the exchange.
 *
 * ── the person on each side of a thread ──
 *
 * The buyer is `thread.inquirerUserId`. The seller is
 * `thread.listing.sellerUserId` — the member who LISTED it, which is not
 * necessarily the member reading the thread, because `requireParty` decides
 * the seller role by TENANT. So a colleague of a blocked lister can still
 * write. That is the same evasion `ExchangeBlock.blockedUserId`'s docblock
 * already records as a known, accepted cost of a person-level control: "a
 * person-level block is evaded by asking a colleague to send instead. It stops
 * a person, not a farm."
 */


/**
 * Refuse further contact from the other party to this thread.
 *
 * SELLER ONLY — the listing owner decides who may keep writing to them. The
 * mirror case (a buyer silencing a seller) is not a thing: the buyer can simply
 * stop opening threads, and closing already tidies one away for either side.
 *
 * Addressed by THREAD rather than by tenant id so the API never has to take a
 * tenant id from a client, and so the caller provably has standing: you can
 * only block someone who has already written to you.
 *
 * Idempotent — blocking twice is one row and not an error.
 */
export async function blockExchangeParty(ctx: RequestContext, threadId: string) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { thread, role } = await requireParty(db, ctx, threadId);
        if (role !== 'seller') {
            throw codedForbidden('BLOCK_SELLER_ONLY', 'Only the seller can block a buyer.');
        }

        const blockedUserId = thread.inquirerUserId;
        const existing = await db.exchangeBlock.findFirst({
            where: { sellerTenantId: ctx.tenantId, blockedUserId },
            select: { id: true },
        });
        if (existing) return { blocked: true, alreadyBlocked: true };

        await db.exchangeBlock.create({
            data: { sellerTenantId: ctx.tenantId, blockedUserId, createdByUserId: ctx.userId },
        });
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'ExchangeBlock',
            entityId: threadId,
            details: `Blocked further contact on thread ${threadId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'ExchangeBlock',
                operation: 'created',
                // The blocked USER id is NOT in `params` — another farm's
                // people have no place in an audit payload this farm can read,
                // and that is more true of a person than it was of a tenant.
                after: { threadId },
                summary: 'Exchange contact blocked',
            },
        });
        return { blocked: true, alreadyBlocked: false };
    });
}

/** Lift a block. Seller only, and reversible by design — see `blockExchangeParty`. */
export async function unblockExchangeParty(ctx: RequestContext, threadId: string) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { thread, role } = await requireParty(db, ctx, threadId);
        if (role !== 'seller') {
            throw codedForbidden('BLOCK_SELLER_ONLY', 'Only the seller can block a buyer.');
        }
        // deleteMany, not delete: absent is the desired end state either way,
        // and a missing row must not be an error on an undo action.
        await db.exchangeBlock.deleteMany({
            where: { sellerTenantId: ctx.tenantId, blockedUserId: thread.inquirerUserId },
        });
        return { blocked: false };
    });
}

/**
 * Open the conversation for a listing, or return the one that exists.
 *
 * Idempotent on (listing, inquirer): a farmer tapping twice gets one thread,
 * not two. The unique constraint is the guarantee; this just reads first so the
 * common path does not rely on catching a violation.
 */
export async function openExchangeThread(ctx: RequestContext, listingId: string) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const listing = await db.exchangeListing.findFirst({
            where: { id: listingId },
            // `sellerUserId` for the person-block check below — the member who
            // LISTED it, which is the only person the seller side of a thread
            // names.
            // `suppressedForDeletionAt` for #1655 — a listing whose seller
            // asked to delete their account cannot start a NEW conversation.
            select: {
                id: true, sellerTenantId: true, sellerUserId: true,
                suppressedForDeletionAt: true,
                // #2865 — a listing a moderator removed cannot start a NEW
                // conversation either.
                removedByModerationAt: true,
                // #3851 — nor can one whose seller is suspended.
                hiddenForSuspensionAt: true,
            },
        });
        // #1655 rides the existing throw, which is both the silence wanted and
        // one fewer server-authored sentence. This path filtered on `id` alone,
        // so a saved link could open a thread against a listing the feed had
        // already stopped showing.
        if (
            !listing || listing.suppressedForDeletionAt
            || listing.removedByModerationAt || listing.hiddenForSuspensionAt
            // This path does not ask for an ACTIVE listing, so a deleted farm's
            // withdrawn one would still open a thread nobody there can read.
            || await isFarmDeleted(db, listing.sellerTenantId)
        ) {
            throw codedNotFound('LISTING_NOT_FOUND', 'That listing was not found.');
        }

        // A seller cannot open a thread against their own listing: there would
        // be no second party. They reply to threads buyers open.
        if (listing.sellerTenantId === ctx.tenantId) {
            throw codedBadRequest(
                'THREAD_OWN_LISTING',
                'You cannot start a conversation on your own listing.',
            );
        }

        // Checked BEFORE the idempotent read below: a blocked person must not
        // be handed back a thread they opened before the block either.
        if (await isBlocked(db, {
            sellerTenantId: listing.sellerTenantId,
            blockedUserId: ctx.userId,
        })) {
            throw codedForbidden('THREAD_BLOCKED', 'That seller is not accepting messages from you.');
        }

        // P5.2b — the PERSON block, and it refuses SILENTLY (owner ruling
        // 2026-10-10). Note the deliberate contrast with the two lines above:
        // the exchange block TELLS the buyer, with its own code and a sentence,
        // because that is a commercial refusal a buyer is entitled to
        // understand. A social block must reveal nothing, so this reuses the
        // genuine not-found above — same code, same message, same status.
        //
        // The two block tables therefore have OPPOSITE disclosure rules, which
        // is the most confusable thing in this phase and the reason it is
        // written here rather than left to the reader.
        //
        // Either direction refuses contact: blocking is mutual silence, and
        // letting the blocker still open a thread would create a conversation
        // the other party cannot see.
        if (await personBlockExists(db, {
            aUserId: ctx.userId,
            bUserId: listing.sellerUserId,
        })) {
            throw codedNotFound('LISTING_NOT_FOUND', 'That listing was not found.');
        }

        // #1298 — one thread per (listing, inquirer PERSON). Two colleagues
        // who each message a listing hold SEPARATE conversations. Keeping farm
        // identity and restricting only visibility had a hole: a colleague who
        // cannot see the existing thread would hit the unique constraint and be
        // handed back a thread they may not read.
        const existing = await db.exchangeThread.findFirst({
            where: { listingId, inquirerUserId: ctx.userId },
            select: { id: true },
        });
        if (existing) return { id: existing.id, created: false };

        // `createMany` with `skipDuplicates`, NOT `create` — and this is a
        // CORRECTNESS choice, not a style one.
        //
        // The read above is a fast path, so the only way to reach here with a
        // row already present is a genuine race: two opens for the same
        // (listing, person) that both miss the read. `create` would then raise
        // P2002 on `@@unique([listingId, inquirerUserId])`, and **a P2002
        // inside an interactive transaction poisons the whole PostgreSQL
        // transaction** — a caught JS error does not un-poison an aborted PG
        // transaction. This function runs inside `runInTenantContext`, which IS
        // a `$transaction`, so catch-and-reread is not available: the reread
        // would itself fail and the caller would get a 500 instead of a thread.
        // `notifications/task-due.ts` and `notifications/agro.ts` both carry
        // that lesson and both reach for `createMany` for the same reason.
        //
        // `skipDuplicates` compiles to `INSERT … ON CONFLICT DO NOTHING`, so
        // nothing is ever thrown and the transaction is never at risk. There is
        // also no `catch` to over-swallow: a real failure — a bad FK, a dead
        // connection — still propagates untouched, which is strictly better
        // than a narrow catch, because a narrow catch is still a judgement
        // about which errors are benign.
        //
        // The cost is that `createMany` returns no ids, so the row is read back
        // below. `result.count` is the exact discriminator: 1 means THIS call
        // inserted, 0 means the conflict target already existed.
        const result = await db.exchangeThread.createMany({
            data: [{ listingId, inquirerTenantId: ctx.tenantId, inquirerUserId: ctx.userId }],
            skipDuplicates: true,
        });

        const row = await db.exchangeThread.findFirst({
            where: { listingId, inquirerUserId: ctx.userId },
            select: { id: true },
        });
        if (!row) {
            // Unreachable: the insert either created the row or found it
            // present. A missing row here means the unique constraint is not
            // the one assumed, so fail loudly rather than inventing an id.
            throw internal(
                'exchangeThread absent after a conflict-tolerant insert — check @@unique([listingId, inquirerUserId])',
            );
        }

        if (result.count === 0) {
            // A concurrent open won. Return ITS thread and write NO audit row:
            // `created: false` means this call created nothing, and a CREATE
            // entry here would assert a creation that did not happen, in a
            // hash-chained trail. Gated on the count rather than on a flag
            // somebody has to remember to set.
            return { id: row.id, created: false };
        }
        await logEvent(db, ctx, {
            action: 'CREATE',
            entityType: 'ExchangeThread',
            entityId: row.id,
            details: `Conversation opened on listing ${listingId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'ExchangeThread',
                operation: 'created',
                after: { listingId },
                summary: 'Exchange conversation',
            },
        });
        return { id: row.id, created: true };
    });
}

/** The thread with its scrollback, newest last (reading order). */
export async function getExchangeThread(
    ctx: RequestContext,
    threadId: string,
    options: { limit?: number; before?: string | null } = {},
): Promise<ExchangeThreadView> {
    assertCanRead(ctx);
    // `Number.isFinite`, not `??`: NaN is neither null nor undefined, so `??`
    // passes it straight through and Math.min/max propagate it to
    // `take: NaN`, which Prisma rejects as a 500. The routes now refuse a
    // malformed `?limit=` with a 400, and this is the choke point that keeps
    // a future caller from reintroducing it.
    const requested = Number.isFinite(options.limit) ? (options.limit as number) : DEFAULT_PAGE_SIZE;
    const limit = Math.min(Math.max(requested, 1), DEFAULT_PAGE_SIZE);
    const before = decodeCursor(options.before);

    return runInTenantContext(ctx, async (db) => {
        const { thread, role, myLastReadAt, counterpartyUnavailable } = await requireParty(
            db,
            ctx,
            threadId,
        );
        const blocked = await isBlocked(db, {
            sellerTenantId: thread.listing.sellerTenantId,
            // The thread's own inquirer, not `ctx.userId`: this flag is what
            // gives the SELLER their unblock control, and the seller reading
            // the thread is not the person who was blocked.
            blockedUserId: thread.inquirerUserId,
        });

        const rows = await db.exchangeMessage.findMany({
            where: { threadId, ...(before ? keysetBefore(before, 'createdAt') : {}) },
            // `id` tiebreaks, for the same reason as the inbox: two messages
            // sharing a `createdAt` are not ordered by the timestamp alone, and
            // the pair straddling a page boundary loses one and repeats the
            // other. In a conversation that means a line somebody wrote either
            // vanishes or is said twice.
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            select: {
                id: true, senderTenantId: true, senderUserId: true, body: true,
                deletedAt: true, createdAt: true,
                // #2865 — a message a moderator removed serves no body either.
                removedByModerationAt: true,
            },
        });

        const hasOlder = rows.length > limit;
        const page = hasOlder ? rows.slice(0, limit) : rows;
        // The OLDEST row of this page — the query is newest-first, so that is
        // the last element, and it is the position the next (older) page
        // continues from.
        const oldest = page.at(-1);

        // #1298 — MY pointer, not my side's. The two columns this replaces
        // moved for every member of the farm, so one colleague opening a
        // thread marked it read for all of them.
        const readAt = myLastReadAt;
        // Counted in the DATABASE, not over the page. Filtering the fetched
        // rows capped the badge at `limit`, so a thread with more unread
        // messages than one page reported the page size and called it a count
        // — precisely the "badge that is wrong" failure, and one that only
        // appears once a conversation is long enough that nobody checks.
        const unreadCount = await db.exchangeMessage.count({
            where: {
                threadId,
                // Not mine, by PERSON: `{ not: ctx.tenantId }` counted a
                // colleague's message as unread for them and hid their own
                // from a count they should see.
                senderUserId: { not: ctx.userId },
                deletedAt: null,
                ...(readAt ? { createdAt: { gt: readAt } } : {}),
            },
        });

        // Names for the senders IN THIS THREAD only — never a general directory
        // lookup. `User` carries no tenantId and no RLS policy, so a wider
        // query would read strangers; this id set is bounded by the page the
        // caller is already entitled to see.
        //
        // `User.name` is NOT encrypted — the model is absent from
        // ENCRYPTED_FIELDS despite the legacy `nameEncrypted` column mapping —
        // so this needs no cross-tenant DEK, which is the thing that would
        // otherwise make a cross-farm name read hard.
        const senderNames = new Map(
            (
                await db.user.findMany({
                    where: { id: { in: [...new Set(page.map((m) => m.senderUserId))] } },
                    select: { id: true, name: true },
                })
            ).map((u) => [u.id, u.name] as const),
        );

        return {
            id: thread.id,
            listingId: thread.listingId,
            listingCommodity: thread.listing.commodity,
            role,
            lastMessageAt: thread.lastMessageAt,
            closed: thread.closedAt !== null,
            // Only meaningful to the seller — they are the only side that can
            // set or lift it — but returned to both because the blocked buyer's
            // screen needs to explain why their composer is refusing, rather
            // than letting them type into a void and collect an error.
            blocked,
            // #2755 — returned for the reason `blocked` above is: a screen
            // that knows why the composer is closed can say so, and one that
            // does not lets the operator type into a void and collect an
            // error.
            //
            // It is about the OTHER party, so the person who asked to be
            // erased sees `false` here — their counterparty is fine. They are
            // refused by the grace-period mutation gate instead (#1655), which
            // is a different refusal with a different code, and that asymmetry
            // is correct: one of them is leaving, the other is waiting.
            counterpartyUnavailable,
            unreadCount,
            // Reversed: the query takes the NEWEST `limit`, the screen reads
            // oldest-first. Sorting ascending and taking `limit` would hand
            // back the start of a long thread instead of its end.
            // Null means there is nothing older. Opaque — see `lib/exchange/cursor`.
            olderCursor: hasOlder && oldest ? encodeCursor({ at: oldest.createdAt, id: oldest.id }) : null,
            messages: page.reverse().map((m) => ({
                id: m.id,
                senderTenantId: m.senderTenantId,
                senderUserId: m.senderUserId,
                senderName: senderNames.get(m.senderUserId) ?? null,
                // #1298 — "sent by ME", the person. It meant "sent by my
                // FARM", which is what rendered a colleague's message as the
                // reader's own.
                mine: m.senderUserId === ctx.userId,
                // Someone else at my farm — the seller admin answering for the
                // listing's creator. Returned rather than derived so every
                // client does not reimplement the same two-id comparison.
                fromMyFarm:
                    m.senderTenantId === ctx.tenantId && m.senderUserId !== ctx.userId,
                // A removed message renders EXACTLY like a deleted one.
                // Telling the counterparty which it was would disclose a
                // moderation action to a third party that nothing requires it
                // to know, and the notifier is already answered by their own
                // report status. The author is told by the Art 17 statement.
                body: m.deletedAt || m.removedByModerationAt ? null : m.body,
                deleted: m.deletedAt !== null || m.removedByModerationAt !== null,
                createdAt: m.createdAt,
            })),
        };
    });
}


/** Rolls back one queued email; never leaves `notifyOtherParty`. */
class SenderEmailLimitReached extends Error {}

/**
 * Tell the other side something was said.
 *
 * ── Why the OUTBOX and not a direct send ──
 *
 * The rest of the Exchange mails directly (`sendInquiryEmail`). This one goes
 * through `enqueueEmail` for a property direct sending does not have: the
 * outbox dedupe key is `tenant:type:email:entityId:DAY`, and a duplicate is
 * skipped silently. Keyed on the THREAD, that yields exactly one nudge per
 * conversation per recipient per day — which is what a chat notification
 * should be. Ten messages in an afternoon is a conversation, not ten emails.
 *
 * ── The same mechanism, the opposite intent ──
 *
 * Earlier the same dedupe was a BUG for insurance leads: keyed on the parcel,
 * a farmer correcting their land size wrote a second lead and the mail was
 * silently dropped. The fix there was to key on the lead, so every ask mails.
 *
 * Both are right. An insurance lead is a discrete event the operator must
 * action individually; a chat message is one of many in a conversation that
 * has a single place to go and look. The question is never "dedupe or not" —
 * it is "does each of these need its own notification".
 *
 * ── When this runs ──
 *
 * NOT inside the sender's transaction. `sendExchangeMessageImpl` queues it with
 * `afterCommit`, so by the time the first line executes the message row is
 * durable and the sender's connection has been returned to the pool. "The
 * message is already committed" below is now a fact about the caller rather
 * than an aspiration — it was neither before, and the call site carries the
 * measurement.
 *
 * Fail-open. The message is already committed; a mail failure must not turn a
 * successful send into an error the sender sees.
 */
async function notifyOtherParty(
    senderTenantId: string,
    senderUserId: string,
    thread: {
        id: string;
        inquirerTenantId: string;
        inquirerUserId: string;
        listing: { sellerTenantId: string; sellerUserId: string; commodity: string };
    },
): Promise<void> {
    const toSeller = senderTenantId === thread.inquirerTenantId;
    const recipientTenantId = toSeller
        ? thread.listing.sellerTenantId
        : thread.inquirerTenantId;
    // #1298 — notifications follow VISIBILITY exactly. The audience is the
    // recipient side's principal plus that farm's OWNER/ADMIN, so the
    // principal is named here: they may be an EDITOR, and the admin query
    // below would miss them. Notifying anyone outside the audience would send
    // a notification whose thread then 404s, and would leak who is talking to
    // whom — which is the privacy this change exists for.
    const recipientPrincipalUserId = toSeller
        ? thread.listing.sellerUserId
        : thread.inquirerUserId;

    // Collected INSIDE the transaction, acted on AFTER it commits.
    const published: Array<{ userId: string; event: NotificationEvent }> = [];
    let emails: Array<{ toEmail: string; locale: string | null; slug: string }> = [];
    let pushTo: ExchangePushRecipient[] = [];

    try {
        // The recipient's memberships are RLS-forced, so this must run in
        // THEIR context — a context-less read returns zero rows and the
        // notification silently goes nowhere.
        await withTenantDb(recipientTenantId, async (db) => {
            const admins = await db.tenantMembership.findMany({
                // The audience: the principal (whatever their role) OR an
                // active OWNER/ADMIN of the recipient farm. An inactive
                // principal is excluded with everyone else — a membership that
                // is not ACTIVE is not an audience member.
                where: {
                    tenantId: recipientTenantId,
                    status: 'ACTIVE',
                    OR: [
                        { userId: recipientPrincipalUserId },
                        { role: { in: ['OWNER', 'ADMIN'] } },
                    ],
                    // Never an erased account — its sole-owner membership
                    // stays ACTIVE (last-OWNER trigger), and an erased
                    // principal is nobody to tell.
                    user: { pseudonymisedAt: null },
                },
                // `uiLanguage` because this crosses a tenant boundary: the
                // reader is a different person from the writer.
                select: {
                    // `id` for the bell row (Notification is per USER), `email`
                    // for the outbox (deduped per ADDRESS). One person holding
                    // two admin memberships is one bell row and one email, but
                    // those are different groupings, so they need two maps.
                    // The role and the two account dates are the push's alone.
                    role: true,
                    user: {
                        select: {
                            id: true,
                            email: true,
                            uiLanguage: true,
                            suspendedAt: true,
                            deletionRequestedAt: true,
                        },
                    },
                    tenant: { select: { slug: true } },
                },
                take: 25,
            });
            if (admins.length === 0) return;

            // One person may hold several admin memberships; keep the first
            // locale seen for an address rather than mailing them twice.
            const byEmail = new Map<string, { locale: string | null; slug: string }>();
            const byUser = new Map<string, { locale: string | null; slug: string }>();
            for (const a of admins) {
                const email = a.user.email;
                if (email && !byEmail.has(email)) {
                    byEmail.set(email, { locale: a.user.uiLanguage, slug: a.tenant.slug });
                }
                if (!byUser.has(a.user.id)) {
                    byUser.set(a.user.id, { locale: a.user.uiLanguage, slug: a.tenant.slug });
                }
            }

            // ── The bell, one row per message ──
            //
            // NOT deduped, deliberately, and this is the whole point of the
            // channel. The email's dedupe key ends in the UTC day, so the
            // second message of a conversation sends no mail — silently. If
            // the bell deduped the same way, a live negotiation would notify
            // on NO channel from the second message onward, which is how this
            // shipped and what this fixes.
            //
            // Written per user rather than with `createMany` because the SSE
            // event needs the row's real id, and `createMany` returns none.
            // The sibling assignment writer passes its `dedupeKey` as the id
            // instead — an option only because it HAS one.
            for (const [userId, { locale, slug }] of byUser) {
                const loc = isLocale(locale) ? locale : RECIPIENT_FALLBACK_LOCALE;
                // Rendered in the RECIPIENT's language, not the sender's.
                // Every other bell writer stores English prose and the bell
                // renders `{n.title}` raw, so a Bulgarian operator reads
                // English — `docs/i18n-airtight-roadmap.md` class B2. It is
                // avoidable here because a Notification row targets exactly
                // ONE user whose `uiLanguage` we have just read: unlike a
                // digest fanned to several recipients, the language IS
                // knowable at the point of authoring.
                const title = await translateFor(loc, 'notificationInApp.exchangeMessage.title');
                const message = await translateFor(loc, 'notificationInApp.exchangeMessage.body', {
                    commodity: thread.listing.commodity,
                });
                const linkUrl = `/t/${slug}/exchange/threads/${thread.id}`;

                const row = await db.notification.create({
                    data: {
                        tenantId: recipientTenantId,
                        userId,
                        type: 'EXCHANGE_MESSAGE',
                        title,
                        message,
                        linkUrl,
                        // Left NULL on purpose — see the comment above and the
                        // `dedupeKey` docblock on the model.
                    },
                    select: { id: true, createdAt: true },
                });

                // QUEUED, not published. The publish has to happen after this
                // transaction COMMITS — see the block below.
                // IDs only (P7.1, #1990) — the client refetches the body
                // over REST. `title`, `message` and `linkUrl` are still built
                // above because the EMAIL below needs them.
                published.push({ userId, event: { id: row.id } });
            }

            // The email enqueue used to sit HERE, inside this transaction, and
            // that lost the bell rows above from the second message of a
            // thread onward. `buildDedupeKey` ends in the UTC DAY, so the
            // outbox INSERT collides; `enqueueEmail` catches Prisma's P2002
            // and returns null, which reads as "duplicate skipped, carry on".
            // Postgres does not agree: a statement error ABORTS the
            // transaction, and only a SAVEPOINT taken beforehand can clear
            // that — and there is none HERE. (Since #1223 the repo has exactly
            // one, in `audit-writer.ts`'s isolated append; this path still has
            // none, which is why the reasoning below stands.) So the
            // COMMIT silently became a ROLLBACK and the notification the
            // operator needed went with it.
            //
            // Measured, not inferred:
            // `tests/integration/notify-transaction-abort.test.ts`.
            //
            // #1102 made the bell deliberately NOT deduped so a live
            // negotiation keeps notifying. Coupling it to a per-day deduped
            // email in one transaction undid exactly that, on exactly the
            // messages it was built for.
            emails = [...byEmail].map(([toEmail, v]) => ({ toEmail, ...v }));
            // One membership per person per farm, so this is one entry each.
            pushTo = admins.map((a) => ({
                userId: a.user.id,
                role: a.role,
                slug: a.tenant.slug,
                locale: isLocale(a.user.uiLanguage) ? a.user.uiLanguage : RECIPIENT_FALLBACK_LOCALE,
                suspendedAt: a.user.suspendedAt,
                deletionRequestedAt: a.user.deletionRequestedAt,
            }));
        });

        // ── After the commit ──
        //
        // Persist, THEN publish. A subscriber that receives an event for a
        // row that is not yet committed would render a notification the next
        // poll cannot find — and with the abort above, for a row that never
        // existed at all. The old code carried this comment INSIDE the
        // transaction, stating the rule it was breaking.
        for (const { userId, event } of published) {
            afterCommit('notify.exchange-message', () =>
                publishNotificationEvent(recipientTenantId, userId, event),
            );
        }

        // A SEPARATE transaction, so a duplicate here can only roll back
        // itself. The bell is already durable; losing today's email for a
        // thread is the deduplication working as designed.
        for (const { toEmail, locale, slug } of emails) {
            try {
                await withTenantDb(recipientTenantId, async (db) => {
                    const queued = await enqueueEmail(db, {
                        tenantId: recipientTenantId,
                        type: 'EXCHANGE_MESSAGE',
                        toEmail,
                        // Required, so there is no "unset" to pass through. A
                        // recipient with no uiLanguage gets the product's own
                        // fallback rather than the sender's language — the
                        // reader is a different person, which is the whole
                        // point of reading uiLanguage in the first place.
                        locale: isLocale(locale) ? locale : RECIPIENT_FALLBACK_LOCALE,
                        // THE THREAD, deliberately — see the docblock.
                        entityId: thread.id,
                        payload: {
                            commodity: thread.listing.commodity,
                            tenantSlug: slug,
                            threadId: thread.id,
                        },
                    });
                    // Counted only once a row exists: a duplicate of today's
                    // email, or a farm that switched email off, sends nothing
                    // and must cost the sender nothing. Over the limit, the
                    // throw takes the row back with this transaction.
                    if (queued && !(await takeExchangeEmail(senderUserId))) {
                        throw new SenderEmailLimitReached();
                    }
                });
            } catch (err) {
                // The bell is durable; only this email is left out.
                if (err instanceof SenderEmailLimitReached) continue;
                // One address failing must not cost the others theirs.
                logger.warn('exchange.message_email_failed', {
                    component: 'exchange-messaging',
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        }

        // The phone, on the bell's cadence rather than the email's. Last,
        // so an unreachable queue cannot cost anybody their email.
        await queueExchangeMessagePushes({
            tenantId: recipientTenantId,
            threadId: thread.id,
            senderUserId,
            ownPrincipalUserId: recipientPrincipalUserId,
            otherPrincipalUserId: toSeller ? thread.inquirerUserId : thread.listing.sellerUserId,
            recipients: pushTo,
        });
    } catch (err) {
        logger.warn('exchange.message_notify_failed', {
            component: 'exchange-messaging',
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * Close a conversation. EITHER party may.
 *
 * Symmetric on purpose: a listing seller who could close unilaterally, with no
 * way back, could silence a buyer mid-negotiation. Sending a message reopens
 * the thread (`sendExchangeMessage`), so this is a soft "I'm done here" that
 * tidies the inbox rather than a lock — which is why it needs no permission
 * beyond being a party, and why there is no separate reopen endpoint.
 *
 * Idempotent: closing an already-closed thread keeps the ORIGINAL timestamp,
 * so "when did this end" does not drift every time someone taps it again.
 */
export async function closeExchangeThread(ctx: RequestContext, threadId: string) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const { thread } = await requireParty(db, ctx, threadId);
        if (thread.closedAt) return { closedAt: thread.closedAt, alreadyClosed: true };

        const now = new Date();
        await db.exchangeThread.update({
            where: { id: threadId },
            data: { closedAt: now },
        });
        await logEvent(db, ctx, {
            action: 'UPDATE',
            entityType: 'ExchangeThread',
            entityId: threadId,
            details: `Conversation closed on thread ${threadId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'ExchangeThread',
                operation: 'updated',
                after: { closedAt: now.toISOString() },
                summary: 'Exchange conversation closed',
            },
        });
        return { closedAt: now, alreadyClosed: false };
    });
}

/** Post a message. Sanitised on write; bumps the thread for inbox ordering. */
export async function sendExchangeMessage(
    ctx: RequestContext,
    threadId: string,
    body: string,
    idempotencyKey?: string | null,
): Promise<{ id: string; createdAt: Date; reopened: boolean; replayed: boolean }> {
    try {
        return await sendExchangeMessageImpl(ctx, threadId, body, idempotencyKey);
    } catch (err) {
        // Race backstop: two retries of the same send both clear the replay
        // check above, then one loses the unique index. The loser re-reads the
        // winner rather than surfacing a 500 for a message that WAS delivered.
        if (idempotencyKey && isUniqueViolation(err)) {
            const prior = await runInTenantContext(ctx, (db) =>
                db.exchangeMessage.findFirst({
                    where: { senderTenantId: ctx.tenantId, clientMutationId: idempotencyKey },
                    select: { id: true, createdAt: true },
                }),
            );
            if (prior) {
                return { id: prior.id, createdAt: prior.createdAt, reopened: false, replayed: true };
            }
        }
        throw err;
    }
}

async function sendExchangeMessageImpl(
    ctx: RequestContext,
    threadId: string,
    body: string,
    idempotencyKey?: string | null,
) {
    assertCanWrite(ctx);
    // Sanitise BEFORE length-checking, so padding with markup cannot smuggle a
    // longer message past the limit.
    const text = sanitizePlainText(body).trim();
    if (!text) throw codedBadRequest('MESSAGE_EMPTY', 'Write a message first.');
    if (text.length > MAX_BODY_LENGTH) {
        throw codedBadRequest(
            'MESSAGE_TOO_LONG',
            'That message is too long.',
            { max: String(MAX_BODY_LENGTH) },
        );
    }

    return runInTenantContext(ctx, async (db) => {
        // Replay check FIRST — before the party, block and closed checks. A
        // retry of a message that was already accepted must return the
        // original result even if the seller has since blocked the sender;
        // otherwise a flaky link turns "your message was delivered" into a
        // 403 for a message that IS in the thread.
        if (idempotencyKey) {
            const prior = await db.exchangeMessage.findFirst({
                where: { senderTenantId: ctx.tenantId, clientMutationId: idempotencyKey },
                select: { id: true, createdAt: true },
            });
            if (prior) {
                return { id: prior.id, createdAt: prior.createdAt, reopened: false, replayed: true };
            }
        }

        const { thread, role, counterpartyUnavailable } = await requireParty(db, ctx, threadId);

        /*
         * #2755 — the other party cannot answer, so this thread takes no more
         * messages. Owner ruling 2026-11-16.
         *
         * Refused for the counterparty's own sake rather than the leaving
         * person's: the mutation choke point already refuses THEM
         * (`isDeletionPending`), so without this the conversation was one-way
         * into a wall for up to thirty days. Accepting a message nobody can
         * ever answer is the worse half of the harm — it is not just unheard,
         * it reads to the sender as delivered.
         *
         * A distinct code, unlike the person block's deliberate 404: there is
         * nothing to conceal about the fact that an answer is not coming, only
         * about the reason. The message carries no reason, and the client's
         * copy is where the sentence lives.
         */
        if (counterpartyUnavailable) {
            throw codedForbidden(
                'THREAD_COUNTERPARTY_UNAVAILABLE',
                'The other party cannot reply at the moment.',
            );
        }

        // Only the BLOCKED side is refused. The seller who pressed block can
        // still write in the thread — the control is "stop them reaching me",
        // not "freeze the record" — and a symmetric refusal would let a seller
        // lock themselves out of their own conversation.
        if (role === 'inquirer'
            && await isBlocked(db, {
                sellerTenantId: thread.listing.sellerTenantId,
                // `thread.inquirerUserId` rather than `ctx.userId`: identical
                // here, because a thread is per-PERSON since #1298 and
                // `requireParty` has already established this caller IS that
                // person. Taking it from the thread keeps the three sites
                // reading from one source.
                blockedUserId: thread.inquirerUserId,
            })) {
            throw codedForbidden('THREAD_BLOCKED', 'That seller is not accepting messages from you.');
        }

        // P5.2b — the PERSON block, and this arm is reached ONLY by the
        // BLOCKER. The blocked party never gets here: `requireParty` above
        // already answered THREAD_NOT_FOUND for them, because a person block
        // hides the conversation from the person it refuses.
        //
        // So this refusal may be explicit, and should be: the blocker knows
        // they blocked someone, concealing it from them would be concealing
        // their own action, and "nothing happens when I press send" is the
        // worst version of that. Nobody else can reach this code, so it is not
        // a probe.
        //
        // Blocking is mutual silence — the alternative lets the blocker keep
        // writing into a conversation the other party cannot see, which turns
        // a block into a one-way megaphone.
        if (await personBlockExists(db, {
            aUserId: ctx.userId,
            bUserId: role === 'inquirer' ? thread.listing.sellerUserId : thread.inquirerUserId,
        })) {
            throw codedForbidden(
                'THREAD_PERSON_BLOCKED',
                'You have blocked this person. Unblock them to continue the conversation.',
            );
        }

        // A closed thread does NOT refuse the message — sending REOPENS it.
        //
        // Closing is a soft "I'm done here" that clears the thread from the
        // active inbox, not a door that locks. Either party may close, so a
        // refusal would let one side mute the other permanently, which is the
        // one outcome a two-party negotiation channel must not allow. Reopening
        // on send also means there is no separate reopen action to find.
        const reopening = thread.closedAt !== null;

        const now = new Date();
        const row = await db.exchangeMessage.create({
            data: {
                threadId,
                senderTenantId: ctx.tenantId,
                senderUserId: ctx.userId,
                body: text,
                createdAt: now,
                clientMutationId: idempotencyKey ?? null,
            },
            select: { id: true, createdAt: true },
        });
        // Denormalised for inbox ordering. Same transaction as the insert, so
        // a thread can never sort by a message that does not exist.
        await db.exchangeThread.update({
            where: { id: threadId },
            // `closedAt: null` unconditionally rather than only when
            // `reopening` — one write either way, and a conditional spread
            // would leave a window where a close landing between the read and
            // this update survives a message that came after it.
            //
            // The SENDER's own read pointer moves too. The inbox computes
            // `hasUnread` as `lastMessageAt > readAt` and does not look at who
            // sent the last message, so without this your own message bumps
            // `lastMessageAt` past your own pointer and your own thread reports
            // unread. (The per-thread `unreadCount` was already right — it
            // filters on `senderTenantId !== ctx.tenantId` — which is why the
            // two disagreed and only the cheap one was wrong.)
            //
            // Monotonic, like `markExchangeThreadRead`: `now` is never behind
            // the stored pointer. It does mean replying without opening marks
            // the other party's earlier messages read — defensible, because you
            // cannot reply to a conversation you have not looked at, and the
            // exact count lives on the thread endpoint either way.
            data: { lastMessageAt: now, closedAt: null },
        });
        // #1298 — the sender's OWN pointer, in its own row. Writing a side's
        // column marked the thread read for every member of that farm, which
        // is the defect this issue exists to fix.
        await markReadFor(db, ctx, threadId, now);
        // Persist, THEN notify — and "then" now means AFTER THE COMMIT, not
        // after the INSERT.
        //
        // This was `await notifyOtherParty(...)` right here, inside the
        // transaction, and the comment above claimed the property the code did
        // not have. `notifyOtherParty` opens its own `withTenantDb` for the
        // recipient (it must: their memberships are RLS-forced), and Prisma
        // does not nest transactions — that inner one is INDEPENDENT and
        // commits on its own connection. So:
        //
        //   • the bell row, the SSE publish and the outbox row all landed
        //     while THIS transaction was still open. If it then rolled back,
        //     the other party had been told to come and read a message that
        //     does not exist — exactly the failure the old comment forbade.
        //     The publish is the unrecoverable half: a row can be reconciled,
        //     an SSE push cannot be recalled.
        //
        //   • every send held TWO pool clients at once. pgbouncer runs
        //     `pool_mode = transaction` with `default_pool_size = 25`, so that
        //     is two of 25 server connections per in-flight message — and once
        //     every client in the local pg pool was held by a sender waiting
        //     for a notify connection, the pool deadlocked and the senders
        //     died on P2028 rather than on anything naming a pool.
        //
        // `afterCommit` queues it against the OUTERMOST transaction, so this
        // stays correct if a future caller wraps `sendExchangeMessage` in a
        // transaction of its own. Recipients and content are untouched.
        afterCommit('exchange.notify_other_party', () =>
            notifyOtherParty(ctx.tenantId, ctx.userId, thread),
        );
        // `replayed` is explicit rather than inferable. A replay that looks
        // identical to a create is a shape a client cannot branch on, and the
        // iOS session asked for exactly this distinction to be named.
        return { id: row.id, createdAt: row.createdAt, reopened: reopening, replayed: false };
    });
}

/**
 * Move the caller's read pointer to now.
 *
 * MONOTONIC. Two tabs, or a slow network, deliver these out of order — and an
 * older timestamp overwriting a newer one rewinds the pointer, resurrecting
 * messages the user has already read. It presents as a bug in the unread
 * badge, which is the last place anyone looks.
 */
export async function markExchangeThreadRead(ctx: RequestContext, threadId: string) {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        // `requireParty` is still the gate: a colleague outside the audience
        // gets THREAD_NOT_FOUND here rather than silently creating a read row
        // for a thread they cannot see.
        const { myLastReadAt } = await requireParty(db, ctx, threadId);
        const now = new Date();
        if (myLastReadAt && myLastReadAt >= now) return { readAt: myLastReadAt };

        await markReadFor(db, ctx, threadId, now);
        return { readAt: now };
    });
}

/** Retract a message. A tombstone, never a hole in the other party's scrollback. */
export async function deleteExchangeMessage(ctx: RequestContext, messageId: string) {
    assertCanWrite(ctx);
    return runInTenantContext(ctx, async (db) => {
        const message = await db.exchangeMessage.findFirst({
            where: { id: messageId },
            select: {
                id: true, senderTenantId: true, senderUserId: true,
                threadId: true, deletedAt: true,
            },
        });
        if (!message) throw codedNotFound('MESSAGE_NOT_FOUND', 'That message was not found.');
        // Only what YOU sent — the person, not the farm. This comment always
        // said "they sent" while the check compared `senderTenantId`, which
        // under #1298's per-person conversations would let a seller ADMIN
        // retract the listing creator's words (and the reverse). Being in the
        // audience grants reading and replying, never editing someone else's
        // message out of a conversation they are part of.
        if (message.senderUserId !== ctx.userId) {
            throw codedForbidden(
                'MESSAGE_NOT_SENDER',
                'You can only retract messages you sent yourself.',
            );
        }
        if (message.deletedAt) return { id: message.id };

        await db.exchangeMessage.update({
            where: { id: messageId },
            data: { deletedAt: new Date() },
        });
        return { id: message.id };
    });
}

/** The caller's conversations, most recently active first. */
export async function listExchangeThreads(
    ctx: RequestContext,
    options: { limit?: number; cursor?: string | null } = {},
) {
    assertCanRead(ctx);
    // `Number.isFinite`, not `??`: NaN is neither null nor undefined, so `??`
    // passes it straight through and Math.min/max propagate it to
    // `take: NaN`, which Prisma rejects as a 500. The routes now refuse a
    // malformed `?limit=` with a 400, and this is the choke point that keeps
    // a future caller from reintroducing it.
    const requested = Number.isFinite(options.limit) ? (options.limit as number) : DEFAULT_PAGE_SIZE;
    const limit = Math.min(Math.max(requested, 1), DEFAULT_PAGE_SIZE);
    const cursor = decodeCursor(options.cursor);
    return runInTenantContext(ctx, async (db) => {
        // P5.2b — threads whose other party has blocked this person are
        // excluded IN THE QUERY, not filtered out of the page afterwards.
        //
        // That is not a style preference. This query takes `limit + 1` rows to
        // learn whether another page exists without a second COUNT; dropping
        // rows after the fact shrinks the page and makes `hasMore` wrong, so a
        // post-filter would turn a block into a pagination bug.
        //
        // One indexed lookup (`UserBlock_blockedUserId_idx`). The empty case is
        // the common one and costs nothing below — an empty `notIn` would
        // match nothing at all in some engines, so the terms are added only
        // when there is something to exclude.
        const blockers = await whoHasBlockedMe(db, ctx.userId);
        const hiddenByBlock = blockers.length > 0
            ? {
                inquirerUserId: { notIn: blockers },
                listing: { sellerUserId: { notIn: blockers } },
            }
            : {};

        // RLS restricts this to threads the caller is a party to, from either
        // side — which is why there is no tenant filter here to write wrongly.
        const rows = await db.exchangeThread.findMany({
            // Two spreads into one `where`, which Prisma ANDs. That relies on
            // the two term sets having DISJOINT keys, so it is worth saying
            // why they cannot collide rather than leaving it to luck:
            // `keysetBefore(cursor, field)` returns `{ OR: [...] }` for every
            // input by construction, and the block terms are
            // `inquirerUserId` / `listing`.
            //
            // An explicit `AND: [...]` would make collision impossible instead
            // of merely absent. I wrote it that way first and backed it out:
            // it moves the cursor filter to `where.AND[0].OR` and breaks two
            // pagination tests that read `where.OR` directly, which is a real
            // cost paid against a collision that `keysetBefore`'s signature
            // does not permit.
            where: {
                ...(cursor ? keysetBefore(cursor, 'lastMessageAt') : {}),
                ...hiddenByBlock,
            },
            // `id` is the tiebreak, and it is not decoration: ordering on
            // `lastMessageAt` alone is not a total order, so two threads
            // sharing a timestamp straddle the page boundary and one is
            // dropped while the other repeats.
            orderBy: [{ lastMessageAt: 'desc' }, { id: 'desc' }],
            // One more than asked, to learn whether another page exists
            // without a second COUNT query.
            take: limit + 1,
            select: {
                id: true, listingId: true, inquirerTenantId: true,
                inquirerUserId: true,
                lastMessageAt: true, closedAt: true,
                // #1298 — the inbox is per PERSON, so the pointer is the
                // caller's own row rather than their side's column.
                reads: { where: { userId: ctx.userId }, select: { lastReadAt: true }, take: 1 },
                listing: {
                    select: {
                        sellerTenantId: true, commodity: true,
                        // Enough to tell two listings of the SAME commodity
                        // apart. `listingCommodity` alone could not: two wheat
                        // threads rendered as two rows differing only by date.
                        regionName: true, quantityTonnes: true,
                        // Opt-in and nullable — a seller may publish a listing
                        // without a display name, so this is NOT an identity
                        // and must not be the only thing distinguishing a row.
                        sellerDisplayName: true,
                    },
                },
            },
        });

        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const last = page.at(-1);

        const threads = page.map((t) => {
            const role = t.inquirerTenantId === ctx.tenantId ? 'inquirer' : 'seller';
            const readAt = t.reads[0]?.lastReadAt ?? null;
            return {
                id: t.id,
                listingId: t.listingId,
                listingCommodity: t.listing.commodity,
                listingRegionName: t.listing.regionName,
                // Decimal -> string at the boundary, like every other quantity
                // on this API. A float here would lose the third decimal place
                // the column carries.
                listingQuantityTonnes: t.listing.quantityTonnes.toString(),
                /**
                 * The SELLER's published name, or null. Deliberately not the
                 * counterparty's: on a seller's row the other party is a buyer,
                 * whose identity sits behind the inquiry contact-reveal gate
                 * and is only shared once the seller accepts. Naming buyers
                 * here would route around that gate.
                 */
                sellerDisplayName: t.listing.sellerDisplayName,
                role: role as 'seller' | 'inquirer',
                lastMessageAt: t.lastMessageAt,
                closed: t.closedAt !== null,
                /** Cheap staleness signal; the exact count needs the thread. */
                hasUnread: !readAt || t.lastMessageAt > readAt,
            };
        });

        return {
            threads,
            // Null means "this is the end", and it is computed from the extra
            // row rather than from `page.length < limit` — a full final page
            // would otherwise advertise a next page that returns nothing.
            nextCursor: hasMore && last ? encodeCursor({ at: last.lastMessageAt, id: last.id }) : null,
        };
    });
}
