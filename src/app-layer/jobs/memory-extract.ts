/**
 * Extract remembered points from conversations that have ENDED (#2671).
 *
 * The queue is `extractedAt IS NULL AND lastTurnAt < cutoff`. That is also the
 * answer to the question #2671 left open — whether extraction runs per
 * conversation end or on a schedule. It is ONE mechanism, not two: "ended" can
 * only ever be an idle timeout, because nothing fires when a person puts their
 * phone down, so a per-conversation-end hook would need this sweep anyway to
 * catch the abandoned ones. `AssistantConversation.lastTurnAt`'s own docblock
 * anticipated it.
 *
 * ## Two queries, and the split is load-bearing
 *
 * `notice-score`'s shape, for its reasons:
 *
 *   · the QUEUE is raw SQL on the global client, so the database does the
 *     anti-join under a LIMIT and the scan is cross-tenant — the sweep has to
 *     find every idle conversation, not one farm's.
 *   · the TURNS go through `runInTenantContext`, because `AssistantTurn.content`
 *     is encrypted under the TENANT's DEK and the client extension is what
 *     decrypts it. Read them raw and the model extracts from ciphertext,
 *     returning a confident nothing with nothing failing.
 *
 * ## A deleted exchange is not extracted (#2695)
 *
 * `deletedAt IS NULL` is in the queue, and it is the easiest clause here to
 * leave out. Without it the sweep reads a conversation the person deleted
 * through «Какво помни асистентът» and writes a PROFILE POINT from it — rule 5
 * violated through a side door, and invisible: the point looks like any other,
 * and the exchange it came from is gone from every screen.
 *
 * Since «Изтрий» is a real delete (owner ruling 2026-12-22), a deleted
 * conversation is simply absent from the queue — the clause stays for rows
 * written before the ruling. The remaining race is one already IN this run:
 * read, sent to the model, deleted by the person meanwhile. The stamp at the
 * end is therefore conditional, and a conversation that is gone rolls back
 * every point learned from it.
 *
 * ## Stamping
 *
 * `extractedAt` is set in the SAME transaction as the facts, and AFTER them.
 * Stamping first loses a conversation permanently on any failure in between;
 * the queue IS the unstamped set, so leaving it unstamped is the retry. That is
 * `statement-dispatch`'s rule.
 *
 * A conversation whose extraction wrote nothing is still stamped — "looked and
 * learned nothing" has to be distinguishable from "not looked at yet", or the
 * queue never drains and every run re-spends on the same conversations.
 *
 * ## What is deliberately NOT stamped
 *
 * A conversation skipped because the flag is OFF for that person, or because
 * their farm is over its AI ceiling. Stamping either would mean that turning
 * the flag on, or paying for more budget, silently skipped every conversation
 * that happened first — `notice-triage-alert`'s rule about the unconfigured
 * branch, which is the same mistake in a different coat.
 */
import { randomUUID } from 'node:crypto';

import prisma from '@/lib/prisma';
import { extractMemoryPoints, type ExistingPoint, type UserTurn } from '@/app-layer/ai/memory-extractor';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { runInTenantContext } from '@/lib/db-context';
import { logger } from '@/lib/observability/logger';
import { isAppError } from '@/lib/errors/types';
import type { RequestContext } from '@/app-layer/types';
import type { JobRunResult, MemoryExtractPayload } from './types';
import {
    AI_CONSENT_VERSION,
    hasCurrentAiConsent,
    hasCurrentExtraDataConsent,
    AI_CONSENT_SELECT,
} from '@/lib/legal/ai-consent';

const COMPONENT = 'memory-extract';

/** The conversation was deleted while it was being extracted. */
class ConversationGoneError extends Error {
    constructor() {
        super('conversation deleted during extraction');
    }
}

/** Refusals that mean "no AI budget at the moment", not a fault in the job. */
const NO_BUDGET_NOW: ReadonlySet<string> = new Set([
    'AI_BUDGET_EXCEEDED',
    'AI_BUDGET_IN_USE',
    'AI_DEPLOYMENT_LIMIT_REACHED',
]);
const MEMORY_FLAG = 'assistant.memory';

/** Conversations per run. */
const DEFAULT_BATCH = 20;
/** Rows read per conversation extracted, so skipped rows do not use the batch. */
const QUEUE_LOOKAHEAD = 10;
/** Quiet minutes after which a conversation counts as ENDED. */
export const DEFAULT_IDLE_MINUTES = 30;
/**
 * Turns read per conversation, and a character ceiling beside it.
 *
 * Two bounds because only one of them is bounded by the other: 40 turns of a
 * pasted spray label is a different prompt from 40 short questions, and the
 * count alone does not say which this is.
 */
const MAX_TURNS = 40;
const MAX_TURN_CHARS = 12_000;

function jobContext(tenantId: string): RequestContext {
    return {
        userId: 'system:memory-extract',
        tenantId,
        requestId: `memory-extract-${tenantId}`,
        role: 'ADMIN',
        permissions: { canRead: true, canWrite: true, canAdmin: true, canAudit: false, canExport: false },
        appPermissions: undefined,
    } as unknown as RequestContext;
}

export async function runMemoryExtract(
    payload: MemoryExtractPayload = {},
): Promise<{ result: JobRunResult }> {
    const jobRunId = `mx-${randomUUID()}`;
    const startedAt = new Date();
    const take = payload.limit ?? DEFAULT_BATCH;
    const idleMinutes = payload.idleMinutes ?? DEFAULT_IDLE_MINUTES;
    const cutoff = new Date(Date.now() - idleMinutes * 60_000);

    let scanned = 0;
    /** Conversations this run tried to extract, against the batch size. */
    let attempted = 0;
    let actioned = 0;
    let skipped = 0;
    let pointsWritten = 0;

    /*
     * Only people with CURRENT AI consent (App Store 5.1.2(i), owner ruling
     * 2026-12-21). This job sends a person's own words to the provider, so a
     * withdrawal must stop it too — not only the routes. A conversation of
     * somebody without consent stays UNSTAMPED, as for the flag below, so it
     * is extracted if they agree later rather than silently skipped for ever.
     * In the WHERE, never a post-filter: `LIMIT` would otherwise fill the batch
     * with rows the loop then throws away.
     *
     * One conversation per farm in turn, oldest first within a farm: "the N
     * oldest anywhere" would give every run to whichever farm has the longest
     * backlog.
     */
    const queue = await prisma.$queryRaw<Array<{ id: string; tenantId: string; userId: string }>>`
        SELECT q."id", q."tenantId", q."userId" FROM (
        SELECT c."id", c."tenantId", c."userId", c."lastTurnAt",
               ROW_NUMBER() OVER (PARTITION BY c."tenantId" ORDER BY c."lastTurnAt" ASC) AS turn
        FROM "AssistantConversation" c
        JOIN "User" u ON u."id" = c."userId"
        WHERE c."extractedAt" IS NULL
          AND c."deletedAt" IS NULL
          AND c."lastTurnAt" < ${cutoff}
          AND u."aiConsentAt" IS NOT NULL
          AND u."aiConsentVersion" = ${AI_CONSENT_VERSION}
          -- The second switch too (owner ruling 2026-12-22): remembered notes
          -- are «extra data», sent to the provider only with it on.
          AND u."aiExtraDataConsentAt" IS NOT NULL
          AND u."aiExtraDataConsentVersion" = ${AI_CONSENT_VERSION}
          -- Nobody suspended or leaving: a suspended account is locked out of
          -- the assistant itself, and a person who asked to be deleted must
          -- not have new notes learned about them during the 30 days. Left
          -- unstamped, so a lifted suspension or a cancelled deletion resumes.
          AND u."suspendedAt" IS NULL
          AND u."deletionRequestedAt" IS NULL
        ) q
        ORDER BY q.turn ASC, q."lastTurnAt" ASC
        LIMIT ${take * QUEUE_LOOKAHEAD}
    `;

    /*
     * Tenants whose ceiling is already known to be reached, for THIS run.
     *
     * The budget is per-tenant and the queue is cross-tenant, so one farm being
     * out of tokens must not stop another's extraction — but re-asking the same
     * exhausted tenant once per conversation is a database aggregate per row for
     * an answer that cannot change inside one run.
     */
    const exhausted = new Set<string>();

    /*
     * guardrail-allow: n+1 — the per-conversation reads cannot be hoisted, and
     * the loop is bounded.
     *
     * `AssistantTurn.content` is encrypted under the TENANT's DEK, so it is
     * only readable inside `runInTenantContext` for THAT tenant. The queue is
     * cross-tenant by design, so one `findMany({ conversationId: { in: [...] } })`
     * would have to pick a single tenant context and would silently return
     * ciphertext — or nothing — for every other farm in the batch. The read is
     * per-tenant because the KEY is per-tenant.
     *
     * The fact read is per-PERSON for the same structural reason: rules 4, 5
     * and 6 are evaluated against that person's own points, and batching them
     * would mean passing one person's profile while extracting another's.
     *
     * Bounded at `DEFAULT_BATCH` (20) conversations tried and ten times that
     * looked at, so this is at most a few hundred indexed reads per run, each
     * backed by a purpose-built composite.
     */
    for (const conv of queue) { // guardrail-allow: n+1
        // The batch bounds EXTRACTIONS. A row skipped for its flag or its
        // farm's budget stays queued by design, so counting it here would let
        // such rows hold the head of the queue for ever.
        if (attempted >= take) break;
        scanned += 1;
        try {
            // Per PERSON, because the flag resolves cohorts per user. An OFF
            // flag leaves the row UNSTAMPED on purpose — see the module note.
            if (!(await isFeatureEnabled(MEMORY_FLAG, conv.userId))) {
                skipped += 1;
                continue;
            }
            if (exhausted.has(conv.tenantId)) {
                skipped += 1;
                continue;
            }

            const ctx = jobContext(conv.tenantId);
            attempted += 1;

            // Only `user` turns. An `assistant` turn may quote tool output —
            // a parcel's area, a block's reading — and rule 1 forbids a farm's
            // records entering a profile that is read across farms. Rule 3's
            // verbatim-quote check then makes that structural rather than
            // merely intended.
            const rows = await runInTenantContext(ctx, (db) =>
                db.assistantTurn.findMany({
                    where: { conversationId: conv.id, role: 'user' },
                    orderBy: { createdAt: 'asc' },
                    take: MAX_TURNS,
                    select: { content: true, createdAt: true },
                }),
            );

            let budget = MAX_TURN_CHARS;
            const turns: UserTurn[] = [];
            for (const r of rows) {
                if (budget - r.content.length < 0) break;
                budget -= r.content.length;
                turns.push({ content: r.content, createdAt: r.createdAt });
            }

            if (turns.length === 0) {
                // Nothing to learn from, and that is a FINISHED conversation
                // rather than a pending one. Stamp it or it is re-read for ever.
                await prisma.assistantConversation.update({
                    where: { id: conv.id },
                    data: { extractedAt: new Date() },
                });
                actioned += 1;
                continue;
            }

            // The person's CURRENT points only (2026-12-22). A superseded
            // version, or a row deleted before «Изтрий» became a real delete,
            // still holds the person's own sentence, and sending it to the
            // provider again would contradict the deletion; the retention
            // sweep removes both kinds. So nothing here is `refused` any more
            // in practice: a deleted point no longer exists to be passed.
            const facts = await prisma.assistantMemoryFact.findMany({
                where: { userId: conv.userId, deletedAt: null, supersededAt: null },
                select: {
                    id: true,
                    text: true,
                    editedByPerson: true,
                    deletedAt: true,
                    supersededAt: true,
                    sourceQuote: true,
                },
            });
            const existing: ExistingPoint[] = facts.map((f) => ({
                id: f.id,
                text: f.text,
                editedByPerson: f.editedByPerson,
                // `refused` is rule 5 — the PERSON's deletion. A supersede is
                // not a refusal, and conflating them would make the extractor
                // treat its own bookkeeping as somebody's wish.
                refused: f.deletedAt !== null,
                sourceQuote: f.sourceQuote,
            }));

            // The gate lives INSIDE `extractMemoryPoints`, beside the spend it
            // guards — see its docblock. The refusal still arrives here, which
            // is what drives the skip-without-stamping and the exhausted memo.
            // Both switches RE-READ just before the words leave. The queue
            // SQL checked them when the batch was read, and a person may have
            // turned either off since — a batch takes minutes. Skipped WITHOUT
            // a stamp, like the flag: turning the switches back on resumes.
            // The account's state is re-read with them, for the same reason:
            // a suspension or a deletion request can land mid-batch.
            const consent = await prisma.user.findUnique({
                where: { id: conv.userId },
                select: { ...AI_CONSENT_SELECT, suspendedAt: true, deletionRequestedAt: true },
            });
            if (
                !consent
                || consent.suspendedAt !== null
                || consent.deletionRequestedAt !== null
                || !hasCurrentAiConsent(consent)
                || !hasCurrentExtraDataConsent(consent)
            ) {
                skipped += 1;
                // Nothing was sent, so the slot goes back: like a flag or
                // budget skip, a row that stays queued must not use the batch.
                attempted -= 1;
                continue;
            }
            // The conversation too, for the same reason: «Изтрий всичко» may
            // have marked it read, or the person deleted it, since the batch
            // was read. Then its words are not sent at all.
            const stillQueued = await prisma.assistantConversation.count({
                where: { id: conv.id, extractedAt: null, deletedAt: null },
            });
            if (stillQueued === 0) {
                skipped += 1;
                logger.info('memory-extract.conversation_deleted', {
                    component: COMPONENT,
                    conversationId: conv.id,
                });
                continue;
            }

            const outcome = await extractMemoryPoints(ctx, turns, existing);

            const now = new Date();
            const written = await prisma.$transaction(async (tx) => {
                let n = 0;
                // Rows THIS transaction replaced: a second point naming the
                // same older one finds nothing left to delete, and that zero
                // is our own doing rather than the person's.
                const replacedHere = new Set<string>();
                for (const point of outcome.points) {
                    if (point.supersedesId) {
                        // The older version is DELETED, not kept beside the new
                        // one (2026-12-22): it holds the person's sentence, and
                        // «Изтрий» on the new point would otherwise leave it.
                        // `userId` in the WHERE keeps the delete to this person.
                        //
                        // Rule 6, at the write: the person may have edited the
                        // point, or deleted it, while the model was answering.
                        // Then nothing matches, and the replacement is NOT
                        // written: an edit is never overwritten, and with the
                        // delete now real there is no older row to fall back on.
                        const replaced = await tx.assistantMemoryFact.deleteMany({
                            where: { id: point.supersedesId, userId: conv.userId, editedByPerson: false },
                        });
                        if (replaced.count > 0) replacedHere.add(point.supersedesId);
                        else if (!replacedHere.has(point.supersedesId)) continue;
                    }
                    await tx.assistantMemoryFact.create({
                        data: {
                            userId: conv.userId,
                            text: point.text,
                            sourceQuote: point.sourceQuote,
                            sourceAt: now,
                            editedByPerson: false,
                        },
                    });
                    n += 1;
                }
                // LAST, and in the same transaction. See the module note.
                // Conditional on the conversation still being there AND still
                // unread: the person may have deleted it, or pressed «Изтрий
                // всичко» (which marks it read), while the model was
                // answering. Points learned from it must not be written then.
                // A zero count rolls the points back.
                const stamped = await tx.assistantConversation.updateMany({
                    where: { id: conv.id, deletedAt: null, extractedAt: null },
                    data: { extractedAt: now },
                });
                if (stamped.count === 0) throw new ConversationGoneError();
                return n;
            });

            pointsWritten += written;
            actioned += 1;

            if (outcome.discarded.length) {
                // A READING, not an error. A high discard count means the
                // prompt is drifting from the rules, which is only visible if
                // the counts are reported.
                logger.info('memory-extract.discarded', {
                    component: COMPONENT,
                    conversationId: conv.id,
                    discarded: outcome.discarded,
                });
            }
        } catch (err) {
            skipped += 1;
            if (err instanceof ConversationGoneError) {
                logger.info('memory-extract.conversation_deleted', {
                    component: COMPONENT,
                    conversationId: conv.id,
                });
                continue;
            }
            if (isAppError(err) && NO_BUDGET_NOW.has(err.code)) {
                // Not an error in this job: the farm is over its ceiling. The
                // row stays unstamped so it is picked up when budget frees, and
                // the tenant is not re-asked for the rest of this run.
                exhausted.add(conv.tenantId);
                attempted -= 1;
                logger.info('memory-extract.budget_exhausted', {
                    component: COMPONENT,
                    tenantId: conv.tenantId,
                });
                continue;
            }
            logger.warn('memory-extract.failed', {
                component: COMPONENT,
                conversationId: conv.id,
                tenantId: conv.tenantId,
                error: err instanceof Error ? err.message : String(err),
            });
        }
    }

    const completedAt = new Date();
    return {
        result: {
            jobName: 'memory-extract',
            jobRunId,
            success: true,
            startedAt: startedAt.toISOString(),
            completedAt: completedAt.toISOString(),
            durationMs: completedAt.getTime() - startedAt.getTime(),
            itemsScanned: scanned,
            itemsActioned: actioned,
            itemsSkipped: skipped,
            /*
             * `success: true` WITH skips is the honest shape — the RUN worked,
             * and the skips are the finding. `notice-score`'s reasoning, with
             * one difference worth naming: a skip here can mean the flag is off
             * for that person, or their farm is over its ceiling, and both
             * leave the row queued. So a persistently non-zero
             * `conversationsLeftQueued` is a real signal rather than noise.
             */
            details: { pointsWritten, conversationsLeftQueued: skipped },
        },
    };
}
