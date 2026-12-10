/**
 * `UserBlock` — one person refusing another (P5.2b, #1593).
 *
 * ## Every operation here runs under `runInUserContext`, and that is the
 * ## opposite of `trust-safety.ts`
 *
 * Worth stating because the two modules sit beside each other and look
 * inconsistent. `ContentReport` has no `app_user` INSERT arm, so a notice must
 * be written on the privileged path. `UserBlock` has all four arms — SELECT
 * (both parties), INSERT, UPDATE and DELETE (blocker only) — so every
 * operation here goes through the person-scoped runner and **the database is
 * the authority on who may do what**, not this file.
 *
 * That is why none of these functions checks "am I the blocker" before
 * writing. The INSERT policy's `WITH CHECK` requires `blockerUserId =
 * current_setting('app.user_id')`, and the DELETE policy's `USING` requires
 * the same, so a forged write is refused with `42501` and a forged delete
 * removes zero rows. A redundant application check would look like the control
 * and would be the thing a future refactor "simplifies" away, leaving the
 * impression that the guard was there.
 *
 * ## A refused DELETE does not raise
 *
 * P5.1's integration suite measured it: with the row visible but the DELETE
 * policy unsatisfied, the statement affects ZERO rows and returns normally.
 * So `unblockPerson` reports the COUNT rather than success, and the route turns
 * 0 into a 404 — otherwise "unblock somebody else's block" would answer 200.
 */
import type { UserContext } from '@/app-layer/types';
import { runInUserContext, type PrismaTx } from '@/lib/db-context';
import { codedBadRequest } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';

export interface PersonBlock {
    blockedUserId: string;
    createdAt: Date;
    /**
     * The blocked person's PUBLISHED name, or null (agrent-ios #755): what
     * the phone's «Блокирани потребители» shows beside «Отблокирай». The same
     * rule a channel post's author follows — only a name they chose to
     * publish, never `User.name`.
     */
    name: string | null;
}

/**
 * Block a person. Idempotent — pressing it twice is one row, not an error.
 *
 * Idempotence is handled by the unique `(blockerUserId, blockedUserId)` and an
 * existence check rather than by `upsert`: an upsert would UPDATE on conflict,
 * and the only updatable column is `createdAt`, so a second press would move
 * the block's age. "When did I block them" is a thing a person asks.
 */
export async function blockPerson(
    ctx: UserContext,
    blockedUserId: string,
): Promise<{ blocked: true; alreadyBlocked: boolean }> {
    if (blockedUserId === ctx.userId) {
        // Refused in the application, not the database, because there is no
        // policy that can express it — `blockerUserId = blockedUserId = me`
        // satisfies the INSERT arm perfectly. A self-block would then hide
        // every thread the person is a party to from themselves, which is a
        // self-inflicted outage that reads as data loss.
        throw codedBadRequest('BLOCK_SELF', 'You cannot block yourself.');
    }

    return runInUserContext(ctx, async (db) => {
        const existing = await db.userBlock.findFirst({
            where: { blockerUserId: ctx.userId, blockedUserId },
            select: { id: true },
        });
        if (existing) return { blocked: true as const, alreadyBlocked: true };

        await db.userBlock.create({
            // `blockerUserId` from the session. The INSERT policy would refuse
            // anything else, so this is belt and braces — but it is the
            // braces: a route that passed a body value here would be refused
            // by Postgres rather than silently honoured.
            data: { blockerUserId: ctx.userId, blockedUserId },
        });

        logger.info('person-blocks.blocked', {
            component: 'person-blocks',
            // The actor, because this is their own action in their own
            // context. The blocked id is NOT logged: it is a third party's
            // identifier in a line about someone else's decision.
            blockerUserId: ctx.userId,
        });

        return { blocked: true as const, alreadyBlocked: false };
    });
}

/**
 * Lift a block.
 *
 * Returns the number of rows removed, which the route maps to 404 on zero.
 * Under RLS a DELETE the policy refuses affects zero rows and does NOT raise,
 * so "did it work" cannot be inferred from the absence of an error.
 */
export async function unblockPerson(
    ctx: UserContext,
    blockedUserId: string,
): Promise<{ removed: number }> {
    return runInUserContext(ctx, async (db) => {
        const result = await db.userBlock.deleteMany({
            where: { blockerUserId: ctx.userId, blockedUserId },
        });
        if (result.count > 0) {
            logger.info('person-blocks.unblocked', {
                component: 'person-blocks',
                blockerUserId: ctx.userId,
            });
        }
        return { removed: result.count };
    });
}

/**
 * The people this person has blocked.
 *
 * Deliberately NOT "and who has blocked me". The SELECT policy admits both
 * sides of a row — it has to, because enforcement runs in the blocked party's
 * context and a row they cannot see cannot refuse them — so the database
 * WOULD return rows naming the caller as `blockedUserId`.
 *
 * Filtering those out here is the product half of the owner's silent-block
 * ruling: the policy must admit the row, and the API must not reveal it. This
 * is the one place in the module where an explicit `where` is load-bearing
 * rather than redundant, and removing it would leak every block against the
 * caller — which is exactly what "never reveal a block to the blocked party"
 * forbids.
 */
export async function listOwnBlocks(ctx: UserContext): Promise<PersonBlock[]> {
    return runInUserContext(ctx, async (db) => {
        const rows = await db.userBlock.findMany({
            // Load-bearing. See the docblock: the policy admits both sides.
            where: { blockerUserId: ctx.userId },
            orderBy: { createdAt: 'desc' },
            take: 500,
            select: { blockedUserId: true, createdAt: true },
        });
        // `PersonProfile` has RLS disabled, so `published: true` is the
        // only thing withholding an unpublished name — asserted in the suite.
        const profiles = rows.length
            ? await db.personProfile.findMany({
                  where: { userId: { in: rows.map((r) => r.blockedUserId) }, published: true },
                  select: { userId: true, displayName: true },
              })
            : [];
        const names = new Map(
            profiles
                .map((p) => [p.userId, p.displayName?.trim() ?? ''] as const)
                .filter(([, n]) => n.length > 0),
        );
        return rows.map((r) => ({ ...r, name: names.get(r.blockedUserId) ?? null }));
    });
}

/**
 * The people `userId` has blocked — the authors a channel read leaves out of
 * that person's own feed, thread and search (agrent-ios #755, owner
 * 2026-12-10, App Store guideline 1.2).
 *
 * ONE direction on purpose. A block hides the blocked person's posts from the
 * BLOCKER; the blocked person keeps seeing channel posts, which are public, so
 * nothing they can observe changes — the silence P5.2b promises. Takes the
 * caller's transaction: a person-context read, where `user_block_select`
 * admits the blocker's own rows.
 */
export async function blockedByMe(db: PrismaTx, userId: string): Promise<string[]> {
    const rows = await db.userBlock.findMany({
        where: { blockerUserId: userId },
        // The same bound as `listOwnBlocks`: a person who has blocked more
        // than 500 people has a problem a feed filter will not solve.
        take: 500,
        select: { blockedUserId: true },
    });
    return rows.map((r) => r.blockedUserId);
}

// ─────────────────────────────────────────────────────────────────────────────
// The block PREDICATES. Moved here from `exchange-messaging.ts` by P8.2
// (#2796), because this module owns `UserBlock` and direct messages need the
// same two questions answered.
//
// Copying them would have been the cheaper edit and the wrong one: two
// spellings of one policy is how the two answers diverge, and #1664 is that
// bill already paid — a person block that did nothing for every pair, always,
// because one half of the system read a different session variable than the
// other.
//
// ── They are portable across BOTH session contexts, and that is a property of
// ── the POLICIES rather than of these functions
//
// Each takes the caller's `PrismaTx`, so what it can read is whatever the
// enclosing context grants. The exchange calls them inside
// `runInTenantContext` (`app.actor_user_id`); the DM path calls them inside
// `runInUserContext` (`app.user_id`). `UserBlock` carries an arm for each —
// `user_block_select` from P5.1 and `user_block_select_actor` from #1664 — and
// both admit the same two people in their own context.
//
// So a change that removes `user_block_select_actor` as "redundant" now breaks
// TWO features, in the silent direction. #1664's probe is the one to re-run if
// either arm is touched: the same row, the same helper, 1 under a user context
// and 0 under a tenant context.
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Is there a block in EITHER direction between these two people?
 *
 * Governs CONTACT — opening a thread and sending a message. Either direction,
 * because blocking somebody is mutual silence: a person who blocked you is not
 * someone you should be able to write to either, and the alternative lets the
 * blocker keep messaging into a conversation the other party cannot see.
 */
export async function personBlockExists(
    db: PrismaTx,
    between: { aUserId: string; bUserId: string },
): Promise<boolean> {
    if (between.aUserId === between.bUserId) return false;
    const row = await db.userBlock.findFirst({
        where: {
            OR: [
                { blockerUserId: between.aUserId, blockedUserId: between.bUserId },
                { blockerUserId: between.bUserId, blockedUserId: between.aUserId },
            ],
        },
        select: { id: true },
    });
    return row !== null;
}

/**
 * Of `candidates`, which are in a block relationship with `personUserId` —
 * BIDIRECTIONAL, for CONTACT (#3065).
 *
 * The batch form of `personBlockExists`, and it lives here for that reason:
 * `UserBlock` is this module's table, and a caller writing its own
 * `OR`-of-two-directions query would be a second spelling of the rule. #1664
 * is what two spellings of one block rule cost — the divergence was a silent
 * disclosure rather than a wrong sentence.
 *
 * ONE query rather than `personBlockExists` per candidate, because the caller
 * has N of them: a channel post may mention five people, and a predicate per
 * person is the D1 no-read-in-a-loop rule.
 *
 * Returns the CANDIDATE ids, never the pair, because that is what a caller
 * filters on. The self-pair is dropped, so a caller may pass its own id among
 * the candidates.
 */
export async function blockedAmong(
    db: PrismaTx,
    personUserId: string,
    candidates: readonly string[],
): Promise<Set<string>> {
    const others = candidates.filter((id) => id !== personUserId);
    if (others.length === 0) return new Set();

    const rows = await db.userBlock.findMany({
        where: {
            OR: [
                { blockerUserId: personUserId, blockedUserId: { in: [...others] } },
                { blockedUserId: personUserId, blockerUserId: { in: [...others] } },
            ],
        },
        select: { blockerUserId: true, blockedUserId: true },
    });

    // Whichever end is NOT the person is the candidate to suppress. Written
    // this way rather than reading one column, because the two `OR` arms put
    // the candidate on opposite ends — and picking a column would silently
    // return the person's own id for half the rows.
    const out = new Set<string>();
    for (const r of rows) {
        out.add(r.blockerUserId === personUserId ? r.blockedUserId : r.blockerUserId);
    }
    return out;
}

/**
 * Has any of `candidates` blocked ME? One-directional, for VISIBILITY.
 *
 * Targeted rather than `whoHasBlockedMe(...).includes(...)` because a person
 * with many blockers would have the whole set fetched to answer a two-element
 * question. The self-pair is filtered out, so a caller may pass its own id
 * among the candidates without knowing its own role yet — which is what lets
 * this run in `requireParty` before the inquirer/seller split.
 */
export async function amIBlockedByAnyOf(
    db: PrismaTx,
    meUserId: string,
    candidates: readonly string[],
): Promise<boolean> {
    const others = candidates.filter((c) => c && c !== meUserId);
    if (others.length === 0) return false;
    const row = await db.userBlock.findFirst({
        where: { blockedUserId: meUserId, blockerUserId: { in: others } },
        select: { id: true },
    });
    return row !== null;
}

/**
 * Everybody who has blocked ME. ONE-directional, for VISIBILITY: the blocked
 * party loses sight of the conversation, the blocker keeps their history.
 * Owner ruling 2026-10-10 — hiding it is what makes the block SILENT, because
 * a thread that stays visible while its composer refuses tells the blocked
 * party exactly as much as an error message would.
 *
 * Returns the SET rather than a boolean so `listExchangeThreads` can put it in
 * a `where` clause. Filtering the page AFTER the query would corrupt
 * pagination: that query takes `limit + 1` rows to learn whether another page
 * exists, so dropping rows afterwards shrinks the page and makes `hasMore`
 * wrong.
 *
 * This docblock sat above `amIBlockedByAnyOf` until P8.2 moved these three
 * here — describing a set-returning function two functions above the one that
 * returns a set, so a reader following it believed the wrong signature. No
 * guard watches for a docblock describing the function below it.
 */
export async function whoHasBlockedMe(db: PrismaTx, meUserId: string): Promise<string[]> {
    const rows = await db.userBlock.findMany({
        where: { blockedUserId: meUserId },
        select: { blockerUserId: true },
    });
    return rows.map((r) => r.blockerUserId);
}