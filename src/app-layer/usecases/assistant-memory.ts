/**
 * «Какво помни асистентът» — the person's own view of their memory (#2671).
 *
 * Four verbs: list, forget one, forget all, edit one. The assistant's own
 * reads and the extraction are separate; this file is the CONTROL surface the
 * owner asked for ("see and delete"), and it is person-scoped rather than
 * tenant-scoped because the memory is one per person across their farms.
 *
 * ## Reads go through `runInUserContext`; writes do not
 *
 * The read uses the user runner so the `memory_fact_owner_read_user` policy
 * arm is actually exercised — defence in depth, and the same arrangement
 * P5.2a uses for a reporter reading their own notice back.
 *
 * Every WRITE goes through the privileged client with `userId` supplied by the
 * caller's session, because `AssistantMemoryFact` deliberately has no
 * `app_user` INSERT/UPDATE/DELETE arm. A caller who could write directly could
 * forge a fact about somebody else or resurrect one they deleted. The `where`
 * clause carrying `userId` is therefore not belt-and-braces — it IS the
 * authorisation, exactly as in `promotion-disclosure`'s inverted arrangement.
 *
 * ## «Изтрий» DELETES the row (owner ruling 2026-12-22)
 *
 * It used to be a tombstone: `forget` set `deletedAt` and kept the row, so the
 * extractor could refuse to re-learn the same point (rule 5). The owner ruled
 * that deleting means deleting, and the cost is stated rather than hidden: the
 * extractor no longer sees a forgotten point, so a LATER conversation in which
 * the person says the same thing again can teach it again. The conversation
 * it came from is already stamped as extracted and is not read twice.
 *
 * `deletedAt` stays on the model for rows written before the ruling; they are
 * not addressable here and `personal-data-retention` removes them.
 */
import { REMEMBERED_POINT_MAX_CHARS } from '@/lib/schemas/assistant-memory-limits';
import { prisma } from '@/lib/prisma';
import { runInUserContext, runInTenantContext } from '@/lib/db-context';
import { codedBadRequest, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import type { PrismaClient } from '@prisma/client';
import type { RequestContext } from '@/app-layer/types';

/**
 * One remembered point as a CLIENT sees it.
 *
 * No `sourceQuote` and no `sourceConversationId`. The evidence is kept
 * server-side (rule 7) because rules 4 and 5 need it, and showing a person the
 * sentence a point was derived from invites "where did you get that" without
 * helping them decide whether to delete it. `rememberedAt` is ISO-8601 and
 * unformatted: the client formats dates, the server does not pre-format one.
 */
export interface RememberedPoint {
    id: string;
    text: string;
    rememberedAt: string;
}

/**
 * The most a person may see at once.
 *
 * The profile is BOUNDED by design — rule 8 clamps what reaches the prompt to
 * roughly 3 KB — so a list longer than this means the extractor is
 * accumulating rather than superseding, which is a defect rather than a page
 * to scroll. Returning a bounded list keeps that visible instead of hiding it
 * behind pagination.
 */
export const REMEMBERED_POINT_LIMIT = 50;

/**
 * The longest an edited point may be, matching what the extractor emits.
 *
 * Re-exported from `lib/schemas/assistant-memory-limits` since #2671, so the
 * shared `EditRememberedPointInput` body and this usecase cannot disagree
 * about the bound. See that module for why it does not live here.
 */
export { REMEMBERED_POINT_MAX_CHARS };

function toPoint(row: { id: string; text: string; sourceAt: Date }): RememberedPoint {
    return { id: row.id, text: row.text, rememberedAt: row.sourceAt.toISOString() };
}

/** This person's live profile, newest first. */
export async function listRememberedPoints(userId: string): Promise<RememberedPoint[]> {
    const rows = await runInUserContext({ userId } as never, (db) =>
        (db as PrismaClient).assistantMemoryFact.findMany({
            // `supersededAt` as well as `deletedAt` (#2671 extraction): both
            // hide a point, and they are separate columns because they are
            // separate facts — the person deleted it, versus a later statement
            // replaced it. A list filtering only one shows points the
            // extractor has already retired.
            where: { userId, deletedAt: null, supersededAt: null },
            select: { id: true, text: true, sourceAt: true },
            orderBy: { sourceAt: 'desc' },
            take: REMEMBERED_POINT_LIMIT,
        }),
    );
    return rows.map(toPoint);
}

/**
 * The profile text for the ASSISTANT's prompt, newest first.
 *
 * A separate function from `listRememberedPoints` because it returns TEXT for
 * a prompt rather than points for a screen, and because it takes the ctx the
 * assistant already has.
 *
 * **The runner is a CONSISTENCY choice, not a correctness one, and I had that
 * wrong first.** `listRememberedPoints` serves «Какво помни асистентът» under
 * `runInUserContext` (`app.user_id`); this serves the assistant mid-answer,
 * where `runInTenantContext` has set `app.actor_user_id`. I wrote that the
 * wrong runner would return ZERO ROWS silently — #1664's shape — and
 * MEASURED that it does not: `AssistantMemoryFact` carries a SELECT arm per
 * session variable, so either runner returns the owner's facts. #1664 bit
 * `UserBlock`, which had only the `app.user_id` arm; #2683 built the second
 * arm here precisely so this read cannot hit it.
 *
 * So `runInTenantContext` is used because the caller's ctx IS a tenant ctx and
 * needs no second shape — and the integration test for this is labelled a
 * SMOKE test, because neither the runner nor the `where` clause can be
 * mutated into a visible failure: RLS confines the read either way.
 *
 * Returns TEXT only. The prompt has no use for ids, and `sourceQuote` is
 * rule 7's server-side evidence — putting it in the prompt would double every
 * point's cost to say the same thing twice.
 */
export async function listRememberedPointsForPrompt(ctx: RequestContext): Promise<string[]> {
    const rows = await runInTenantContext(ctx, (db) =>
        (db as PrismaClient).assistantMemoryFact.findMany({
            where: { userId: ctx.userId, deletedAt: null, supersededAt: null },
            select: { text: true },
            orderBy: { sourceAt: 'desc' },
            take: REMEMBERED_POINT_LIMIT,
        }),
    );
    return rows.map((r) => r.text);
}

/**
 * «Изтрий» one point. Idempotent, and a point that is not this person's is
 * reported as NOT FOUND rather than as forbidden — a 403 would confirm the id
 * exists, which is the posture P5.2b uses for the same reason.
 *
 * What it does not prevent: a conversation not yet read by the extraction
 * sweep — a LATER one, or an EARLIER one still waiting — in which the person
 * said the same thing can teach the point again. Unlike «Изтрий всичко», this
 * does not stamp waiting conversations: that would throw away everything else
 * they hold, to forget one sentence.
 */
export async function forgetRememberedPoint(userId: string, id: string): Promise<void> {
    const { count } = await prisma.assistantMemoryFact.deleteMany({
        // `userId` in the WHERE is the authorisation, not a filter.
        // A superseded point is not addressable: the person cannot see it, so
        // it answers the same NOT FOUND as an unknown id.
        where: { id, userId, deletedAt: null, supersededAt: null },
    });
    if (count === 0) throw codedNotFound('MEMORY_POINT_NOT_FOUND', 'That remembered point was not found.');
}

/**
 * «Изтрий всичко». Returns how many were forgotten, so the UI can say.
 *
 * Deletes EVERY row the person has, superseded versions included: an older
 * version of a point holds the same kind of content, and «everything» cannot
 * leave it behind. The count is the VISIBLE rows only, so it matches what the
 * person was looking at — «Изтрих 7» to somebody who could see four would be
 * a worse answer than the smaller number.
 *
 * In the same transaction, every conversation of the person's that the
 * extraction sweep has not read yet is stamped as read: otherwise a
 * conversation that ended before the press would bring points back although
 * the person said nothing new. Only conversations AFTER the press can teach
 * the assistant again. A conversation still going on is stamped too, so the
 * rest of it is not read either: the queue never reads a conversation twice.
 */
export async function forgetAllRememberedPoints(userId: string): Promise<number> {
    return prisma.$transaction(async (tx) => {
        // The conversations FIRST: a sweep committing between the two steps
        // would otherwise leave the point it just wrote behind. Once they are
        // marked, its conditional stamp matches nothing and its points roll
        // back (`memory-extract`).
        await tx.assistantConversation.updateMany({
            where: { userId, extractedAt: null },
            data: { extractedAt: new Date() },
        });
        const visible = await tx.assistantMemoryFact.deleteMany({
            where: { userId, deletedAt: null, supersededAt: null },
        });
        await tx.assistantMemoryFact.deleteMany({ where: { userId } });
        return visible.count;
    });
}

/**
 * Edit a point — rule 6. `editedByPerson` is what stops the extractor
 * rewriting it afterwards, so setting it is the whole point of this verb
 * rather than a side effect of changing the text.
 *
 * The text is SANITISED on the way in like any other stored prose, and it
 * re-enters the prompt on every later answer — so this is typed text going
 * into the model's context and falls under the same fencing the live question
 * gets. A person editing their own point cannot escalate anything (rule 2: a
 * remembered point is data and authorises nothing), but it can still carry an
 * instruction-shaped sentence, and the prompt builder must treat it as data.
 */
export async function editRememberedPoint(
    userId: string,
    id: string,
    text: string,
): Promise<RememberedPoint> {
    const clean = sanitizePlainText(text);
    // `sanitizePlainText` TRIMS since #1825, so a whitespace-only edit is
    // empty here rather than truthy — which is why this check is after it.
    if (!clean) {
        /*
         * A BAD REQUEST, deliberately not `codedNotFound`, which is what this
         * file answers for an id that is unknown, already forgotten or
         * somebody else's. Those three are indistinguishable ON PURPOSE (a 403
         * would confirm the id exists), and reusing the same status for "your
         * text was blank" would fold a body-validation failure into that
         * privacy posture: a client could no longer tell a point that is not
         * theirs from a point that is theirs and an edit it sent wrong.
         */
        throw codedBadRequest('MEMORY_POINT_EMPTY', 'A remembered point cannot be empty.');
    }
    const { count } = await prisma.assistantMemoryFact.updateMany({
        where: { id, userId, deletedAt: null, supersededAt: null },
        data: {
            text: clean.slice(0, REMEMBERED_POINT_MAX_CHARS),
            editedByPerson: true,
            /*
             * The EVIDENCE becomes their correction — rules 3, 4 and 6 meeting.
             *
             * Not a detail: an edited point whose `sourceQuote` still held the
             * superseded sentence would be MISLEADING evidence, and rules 4
             * and 5 are built on reading it. "The latest statement wins" means
             * the latest statement IS the evidence, and rule 3 says a point
             * may only be learned from the person's own words — a correction
             * they typed is the purest case of that.
             *
             * It also means the extractor cannot later re-derive the OLD point
             * from the old quote, which is rule 5's property arriving for
             * free: the evidence it would have matched is gone.
             *
             * Sanitised by the same `clean` value as `text`, so both encrypted
             * free-text columns on this row go through `sanitizePlainText` at
             * the one path a person writes them.
             */
            sourceQuote: clean.slice(0, REMEMBERED_POINT_MAX_CHARS),
            sourceAt: new Date(),
        },
    });
    if (count === 0) throw codedNotFound('MEMORY_POINT_NOT_FOUND', 'That remembered point was not found.');

    const row = await prisma.assistantMemoryFact.findFirstOrThrow({
        where: { id, userId },
        select: { id: true, text: true, sourceAt: true },
    });
    return toPoint(row);
}
