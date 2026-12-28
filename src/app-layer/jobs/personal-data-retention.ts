/**
 * Personal-data retention for what is not a farm record (owner rulings
 * 2026-12-22). Daily, and a DRY RUN until the owner turns it on.
 *
 * Six kinds, each bounded:
 *
 *   - **sessions** — `UserSession` rows (IP address, user agent, last
 *     activity) `SESSION_RETENTION_DAYS` after the session ENDED: revoked, or
 *     expired. A session still live is never touched, whatever its age;
 *     `revokedAt IS NULL AND expiresAt > now` cannot match the predicate.
 *     Nor is an UNREVOKED expired session that an iPhone's push registration
 *     still names: APNs delivery (`withoutEndedSessions`) reads a missing row
 *     as signed out and removes the registration, while a phone merely past
 *     its idle date must still receive. A revoked one goes regardless; the
 *     same check already drops its registration. A BROWSER's session is not
 *     kept: it is silent from its date on, so nothing is owed to it, and its
 *     web push registration goes in the same statement, because no send would
 *     be sure to come and drop it. Deleting a row this late
 *     cannot make a token valid again, though the session check reads a
 *     missing row as not revoked: the period outlasts the longest token
 *     window (`retention-periods.ts`), and the native refresh tokens go with
 *     the row.
 *     Every reader of sessions (the concurrency cap, «Моите устройства», the
 *     admin session lists) reads live sessions only, so none of them sees a
 *     row this removes. The native refresh tokens and auth codes of a deleted
 *     session go with it by the FK cascade, and both checks already refuse a
 *     missing row.
 *   - **e-mail copies** — `NotificationOutbox` rows `EMAIL_COPY_RETENTION_DAYS`
 *     after they were sent (`sentAt`) or finally failed. A FAILED row records
 *     no failure time, so its last activity is the later of `createdAt` and
 *     `sendAfter` — the send claim moves `sendAfter` forward as a lease, so it
 *     is never earlier than the last attempt. A PENDING row is never deleted.
 *     Every type is covered, insurance-lead and other platform mail included:
 *     they are copies of mail already sent, and the lead itself lives on
 *     `InsuranceLead` under its own retention job. Deleting a sent row does
 *     not let it be sent again: both outbox writers (`enqueueEmail`, the
 *     digest dispatcher) build `dedupeKey` with the UTC DAY in it, so the key
 *     a producer would use 90 days later is a different key anyway.
 *   - **AI usage** — `AiUsageEvent.userId` set to NULL
 *     `AI_USAGE_PERSON_LINK_MONTHS` (calendar months) after `createdAt`. The
 *     row and its totals stay; the AI budget reads per farm and month and
 *     never by person.
 *   - **hidden assistant rows** — `AssistantConversation` (turns by cascade)
 *     and `AssistantMemoryFact` rows that still carry `deletedAt`. «Изтрий»
 *     became a real delete on 2026-12-22; these are the tombstones written
 *     before, removed at any age.
 *   - **direct conversations** — a `Conversation` and everything in it,
 *     stored photographs included, `DIRECT_CONVERSATION_RETENTION_MONTHS`
 *     (calendar months) after its LAST message, or after it was opened when
 *     nobody wrote (OD65). The date is `lastMessageAt`, which every send
 *     stamps; a message that is younger holds the conversation whatever that
 *     column says. A conversation with a message under a report that is not
 *     decided is kept, and counted as `directConversationsHeld`. The copy a
 *     report took (`ReportSnapshot`) is never touched: it ends with its case.
 *     Deleted one at a time, because of the photographs: see
 *     `direct-conversation-retention`.
 *   - **notice scores** — `NoticeScore` rows `NOTICE_SCORE_RETENTION_DAYS`
 *     after they were written (OD67). `notice-score` takes only reports
 *     younger than the same period, so a deleted score is not written again.
 *
 * ## Dry run by default
 *
 * Each kind has its OWN flag (`RETENTION_FLAGS`). A kind whose flag is
 * absent or OFF is COUNTED with the same predicate it would delete with, and
 * the count is logged; nothing changes. So with no rows at all the whole job
 * is a dry run, and the owner turns kinds on one at a time after reading the
 * production counts. A payload `dryRun` can force a dry run but never force
 * enforcement.
 *
 * ## Bounded
 *
 * Each statement carries its own `LIMIT` inside a subquery (`deleteMany`
 * takes no `take`), repeated until a chunk comes back short or the per-run cap
 * is reached — the `usage-event-retention` shape, for its reason: after an
 * outage the first run must not be the longest statement on the box. Rows not
 * reached today are reached tomorrow.
 *
 * No tenant context: retention is a platform duty across every farm, and the
 * job's connection satisfies `superuser_bypass`. It reads no encrypted column.
 *
 * `NoticeScore` rows are deleted by their date alone. No score is ever read
 * here: `notice-score-is-shadow-only` holds that.
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';
import { prisma as defaultPrisma } from '@/lib/prisma';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { logger } from '@/lib/observability/logger';
import {
    AI_USAGE_PERSON_LINK_MONTHS,
    DIRECT_CONVERSATION_RETENTION_MONTHS,
    EMAIL_COPY_RETENTION_DAYS,
    NOTICE_SCORE_RETENTION_DAYS,
    SESSION_RETENTION_DAYS,
} from '@/lib/privacy/retention-periods';
import { deleteDirectConversation } from './direct-conversation-retention';
import type { JobRunResult, PersonalDataRetentionPayload } from './types';

/**
 * One switch per kind. Absent or OFF is a dry run for that kind. The two
 * assistant tombstone kinds share one: they are one cleanup of the rows the
 * old «Изтрий» left behind.
 */
export const RETENTION_FLAGS = {
    sessions: 'privacy.retention-sessions',
    emailCopies: 'privacy.retention-email-copies',
    aiUsage: 'privacy.retention-ai-usage',
    hiddenConversations: 'privacy.retention-assistant-tombstones',
    hiddenFacts: 'privacy.retention-assistant-tombstones',
    directConversations: 'privacy.retention-direct-messages',
    noticeScores: 'privacy.retention-notice-scores',
} as const;

/**
 * Each kind's switch, read with a LITERAL key: the flag guard requires an
 * operator to be able to find the flag that gates a job by reading it, which
 * an index into `RETENTION_FLAGS` defeats. The literals and that map name the
 * same keys; the integration test drives the switches through the map.
 */
async function retentionSwitches(): Promise<Record<Kind, boolean>> {
    const [sessions, emailCopies, aiUsage, tombstones, directConversations, noticeScores] = await Promise.all([
        isFeatureEnabled('privacy.retention-sessions', null),
        isFeatureEnabled('privacy.retention-email-copies', null),
        isFeatureEnabled('privacy.retention-ai-usage', null),
        isFeatureEnabled('privacy.retention-assistant-tombstones', null),
        isFeatureEnabled('privacy.retention-direct-messages', null),
        isFeatureEnabled('privacy.retention-notice-scores', null),
    ]);
    return {
        sessions, emailCopies, aiUsage, hiddenConversations: tombstones, hiddenFacts: tombstones,
        directConversations, noticeScores,
    };
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows per statement. */
const CHUNK = 5_000;
/**
 * Rows per statement for sessions: deleting one cascades to its refresh
 * tokens and native auth codes, so a statement touches several rows per
 * session and holds its locks longer.
 */
const SESSION_CHUNK = 500;
/** Conversations chosen at a time. Each is then deleted in its own transaction. */
const CONVERSATION_CHUNK = 100;
/** Statements per kind per run. */
const MAX_CHUNKS = 20;

export interface RetentionCutoffs {
    sessions: Date;
    emailCopies: Date;
    aiUsage: Date;
    directConversations: Date;
    noticeScores: Date;
}

/**
 * `months` calendar months before `now`, with the day CLAMPED to the target
 * month's last day: `setUTCMonth` alone turns 29 February minus twelve months
 * into 1 March, and 31 March minus one month into 3 March.
 */
export function monthsBefore(now: Date, months: number): Date {
    const d = new Date(now.getTime());
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() - months);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d;
}

export function retentionCutoffs(now: Date): RetentionCutoffs {
    const aiUsage = monthsBefore(now, AI_USAGE_PERSON_LINK_MONTHS);
    return {
        sessions: new Date(now.getTime() - SESSION_RETENTION_DAYS * DAY_MS),
        emailCopies: new Date(now.getTime() - EMAIL_COPY_RETENTION_DAYS * DAY_MS),
        aiUsage,
        directConversations: monthsBefore(now, DIRECT_CONVERSATION_RETENTION_MONTHS),
        noticeScores: new Date(now.getTime() - NOTICE_SCORE_RETENTION_DAYS * DAY_MS),
    };
}

/** Nothing was said in the conversation since `cutoff`. */
const silentSince = (cutoff: Date) => Prisma.sql`(
    ("lastMessageAt" < ${cutoff} OR ("lastMessageAt" IS NULL AND "createdAt" < ${cutoff}))
    AND NOT EXISTS (
        SELECT 1 FROM "DirectMessage" m
        WHERE m."conversationId" = "Conversation"."id" AND m."createdAt" >= ${cutoff})
)`;

/** A message in the conversation is under a report nobody has decided. */
const UNDER_OPEN_REPORT = Prisma.sql`EXISTS (
    SELECT 1 FROM "DirectMessage" m
    JOIN "ContentReport" r ON r."subjectKind" = 'DIRECT_MESSAGE' AND r."subjectId" = m."id"
    WHERE m."conversationId" = "Conversation"."id" AND r."status" NOT IN ('ACTIONED', 'REJECTED')
)`;

/** The rows each kind selects. Shared by the count and the write. */
function predicates(c: RetentionCutoffs) {
    return {
        sessions: Prisma.sql`(
            ("revokedAt" IS NOT NULL AND "revokedAt" < ${c.sessions})
            OR ("revokedAt" IS NULL AND "expiresAt" < ${c.sessions}
                AND NOT EXISTS (
                    SELECT 1 FROM "PushSubscription" p
                    WHERE p."platform" = 'IOS'
                      AND p."userSessionId" = "UserSession"."sessionId"
                      AND p."userId" = "UserSession"."userId"))
        )`,
        emailCopies: Prisma.sql`(
            ("status" = 'SENT' AND COALESCE("sentAt", "sendAfter", "createdAt") < ${c.emailCopies})
            OR ("status" = 'FAILED' AND GREATEST("createdAt", "sendAfter") < ${c.emailCopies})
        )`,
        aiUsage: Prisma.sql`("userId" IS NOT NULL AND "createdAt" < ${c.aiUsage})`,
        hiddenConversations: Prisma.sql`("deletedAt" IS NOT NULL)`,
        // Superseded versions too: since 2026-12-22 a supersede deletes the
        // older row, and the ones written before still hold the person's
        // sentence.
        hiddenFacts: Prisma.sql`("deletedAt" IS NOT NULL OR "supersededAt" IS NOT NULL)`,
        directConversations: Prisma.sql`(${silentSince(c.directConversations)} AND NOT ${UNDER_OPEN_REPORT})`,
        noticeScores: Prisma.sql`("createdAt" < ${c.noticeScores})`,
    };
}

type Kind = keyof ReturnType<typeof predicates>;

const TABLE: Record<Kind, string> = {
    sessions: 'UserSession',
    emailCopies: 'NotificationOutbox',
    aiUsage: 'AiUsageEvent',
    hiddenConversations: 'AssistantConversation',
    hiddenFacts: 'AssistantMemoryFact',
    directConversations: 'Conversation',
    noticeScores: 'NoticeScore',
};

export interface PersonalDataRetentionResult {
    /** True when no kind was enforced. */
    dryRun: boolean;
    /** Kinds whose rows were changed this run; every other kind was counted. */
    enforced: Kind[];
    /** Rows deleted, or in a dry run the rows that WOULD be. */
    sessions: number;
    emailCopies: number;
    /** Rows whose person id was (or would be) cleared. */
    aiUsage: number;
    hiddenConversations: number;
    hiddenFacts: number;
    directConversations: number;
    noticeScores: number;
    /** Kinds that hit the per-run cap and have more to do tomorrow. */
    reachedCap: Kind[];
    /** Kinds whose statement failed this run; the others still ran. */
    failed: Kind[];
    /**
     * Messages in the conversations counted above, and how many of them carry
     * a stored photograph. Both go with the conversation.
     */
    directMessagesCascaded: number;
    directMessagePhotos: number;
    /** Conversations past the period and kept, because of an open report. */
    directConversationsHeld: number;
    /**
     * Refresh tokens and native auth codes hanging from the sessions counted
     * above, which their deletion removes by cascade (or would, in a dry run).
     */
    sessionCredentialsCascaded: number;
    /**
     * E-mail copies still PENDING past the e-mail retention period. Counted,
     * never deleted: a row waiting to be sent is mail somebody is owed.
     */
    pendingEmailsPastRetention: number;
}

export interface PersonalDataRetentionOptions {
    now?: Date;
    db?: typeof defaultPrisma;
    /** Force a dry run. Cannot force enforcement: only the flag can. */
    dryRun?: boolean;
    chunk?: number;
    /** Rows per statement for sessions; never more than `chunk`. */
    sessionChunk?: number;
    /** Conversations chosen at a time; never more than `chunk`. */
    conversationChunk?: number;
    maxChunks?: number;
}

async function countCascaded(db: typeof defaultPrisma, where: Prisma.Sql): Promise<number> {
    const rows = await db.$queryRaw<{ n: bigint }[]>(Prisma.sql`
        SELECT (
            (SELECT count(*) FROM "NativeRefreshToken" WHERE "userSessionId" IN (SELECT id FROM "UserSession" WHERE ${where}))
          + (SELECT count(*) FROM "NativeAuthCode" WHERE "userSessionId" IN (SELECT id FROM "UserSession" WHERE ${where}))
        )::bigint AS n`);
    return Number(rows[0]?.n ?? 0);
}

async function countKind(db: typeof defaultPrisma, kind: Kind, where: Prisma.Sql): Promise<number> {
    const rows = await db.$queryRaw<{ n: bigint }[]>(
        Prisma.sql`SELECT count(*)::bigint AS n FROM ${Prisma.raw(`"${TABLE[kind]}"`)} WHERE ${where}`,
    );
    return Number(rows[0]?.n ?? 0);
}

/** What goes with the conversations `where` selects, and what an open report keeps. */
async function countConversationContent(db: typeof defaultPrisma, where: Prisma.Sql, cutoff: Date) {
    const [r] = await db.$queryRaw<{ messages: bigint; photos: bigint; held: bigint }[]>(Prisma.sql`
        SELECT count(*) AS "messages", count("attachmentKey") AS "photos",
               (SELECT count(*) FROM "Conversation" WHERE ${silentSince(cutoff)} AND ${UNDER_OPEN_REPORT}) AS "held"
        FROM "DirectMessage"
        WHERE "conversationId" IN (SELECT "id" FROM "Conversation" WHERE ${where})`);
    return {
        directMessagesCascaded: Number(r?.messages ?? 0),
        directMessagePhotos: Number(r?.photos ?? 0),
        directConversationsHeld: Number(r?.held ?? 0),
    };
}

/**
 * In id order and never back to the start, so a conversation whose photograph
 * cannot be deleted is passed over instead of being chosen again and again.
 */
async function applyConversations(
    db: typeof defaultPrisma, where: Prisma.Sql, chunk: number, maxChunks: number, onDeleted: () => void,
): Promise<{ capped: boolean; failures: number }> {
    let after = '';
    let failures = 0;
    for (let i = 0; i < maxChunks; i++) {
        const rows = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
            SELECT "id" FROM "Conversation" WHERE "id" > ${after} AND ${where} ORDER BY "id" LIMIT ${chunk}`);
        for (const { id } of rows) {
            try {
                const outcome = await deleteDirectConversation(db, id, where);
                if (outcome === 'deleted') onDeleted();
                if (outcome === 'failed') failures += 1;
            } catch (err) {
                failures += 1;
                logger.error('personal-data-retention.conversation_failed', {
                    component: 'personal-data-retention',
                    conversationId: id,
                    error: err instanceof Error ? err.name : 'unknown',
                });
            }
        }
        if (rows.length < chunk) return { capped: false, failures };
        after = rows[rows.length - 1]!.id;
    }
    return { capped: true, failures };
}

/**
 * Each chunk commits on its own, so its count is reported through `onChunk`
 * as it lands: a later chunk that throws must not lose the rows already
 * changed.
 */
async function applyKind(
    db: typeof defaultPrisma, kind: Kind, where: Prisma.Sql, chunk: number, maxChunks: number,
    onChunk: (changed: number) => void,
): Promise<{ capped: boolean }> {
    const table = Prisma.raw(`"${TABLE[kind]}"`);
    for (let i = 0; i < maxChunks; i++) {
        const changed = kind === 'aiUsage'
            ? await db.$executeRaw(Prisma.sql`
                UPDATE ${table} SET "userId" = NULL
                WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${chunk})`)
            : kind === 'sessions'
              ? await db.$executeRaw(Prisma.sql`
                WITH gone AS (SELECT id, "sessionId", "userId" FROM ${table} WHERE ${where} LIMIT ${chunk}),
                dropped AS (
                    DELETE FROM "PushSubscription" p USING gone
                    WHERE p."platform" = 'WEB'
                      AND p."userSessionId" = gone."sessionId" AND p."userId" = gone."userId")
                DELETE FROM ${table} WHERE id IN (SELECT id FROM gone)`)
              : await db.$executeRaw(Prisma.sql`
                DELETE FROM ${table}
                WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${chunk})`);
        onChunk(changed);
        if (changed < chunk) return { capped: false };
    }
    return { capped: true };
}

export async function runPersonalDataRetention(
    opts: PersonalDataRetentionOptions = {},
): Promise<PersonalDataRetentionResult> {
    const db = opts.db ?? defaultPrisma;
    const now = opts.now ?? new Date();
    const chunk = opts.chunk ?? CHUNK;
    const maxChunks = opts.maxChunks ?? MAX_CHUNKS;
    const cutoffs = retentionCutoffs(now);
    const where = predicates(cutoffs);

    const result: PersonalDataRetentionResult = {
        dryRun: true,
        enforced: [],
        sessions: 0, emailCopies: 0, aiUsage: 0, hiddenConversations: 0, hiddenFacts: 0,
        directConversations: 0, noticeScores: 0,
        reachedCap: [],
        failed: [],
        directMessagesCascaded: 0,
        directMessagePhotos: 0,
        directConversationsHeld: 0,
        sessionCredentialsCascaded: 0,
        pendingEmailsPastRetention: 0,
    };
    // A payload can only make it safer: with `dryRun` the flags are not read.
    const switches = opts.dryRun === true ? null : await retentionSwitches();
    // Each kind on its own: one table's failure must not stop the others, and
    // the summary below is written whatever happened, with the counts reached.
    for (const kind of Object.keys(where) as Kind[]) {
        try {
            if (kind === 'sessions') result.sessionCredentialsCascaded = await countCascaded(db, where.sessions);
            if (kind === 'directConversations') {
                Object.assign(result, await countConversationContent(db, where[kind], cutoffs.directConversations));
            }
            const enforce = switches?.[kind] === true;
            if (!enforce) {
                result[kind] = await countKind(db, kind, where[kind]);
                continue;
            }
            const size = kind === 'sessions' ? Math.min(chunk, opts.sessionChunk ?? SESSION_CHUNK) : chunk;
            // Before the first write: if a later chunk throws, the run still
            // reports this kind as enforced, with the rows already changed.
            result.enforced.push(kind);
            result.dryRun = false;
            result[kind] = 0;
            if (kind === 'directConversations') {
                const size = Math.min(chunk, opts.conversationChunk ?? CONVERSATION_CHUNK);
                const { capped, failures } = await applyConversations(db, where[kind], size, maxChunks, () => {
                    result[kind] += 1;
                });
                if (capped) result.reachedCap.push(kind);
                if (failures > 0) result.failed.push(kind);
                continue;
            }
            const { capped } = await applyKind(db, kind, where[kind], size, maxChunks, (changed) => {
                result[kind] += changed;
            });
            if (capped) result.reachedCap.push(kind);
        } catch (err) {
            result.failed.push(kind);
            logger.error('personal-data-retention.kind_failed', {
                component: 'personal-data-retention',
                kind,
                error: err instanceof Error ? err.name : 'unknown',
            });
        }
    }
    try {
        const rows = await db.$queryRaw<{ n: bigint }[]>(Prisma.sql`
            SELECT count(*)::bigint AS n FROM "NotificationOutbox"
            WHERE "status" = 'PENDING' AND "createdAt" < ${cutoffs.emailCopies}`);
        result.pendingEmailsPastRetention = Number(rows[0]?.n ?? 0);
    } catch {
        // A reading, not a duty: the summary is still written.
    }

    logger.info(result.dryRun ? 'personal-data-retention.dry_run' : 'personal-data-retention.applied', {
        component: 'personal-data-retention',
        ...result,
        periods: {
            sessionDays: SESSION_RETENTION_DAYS,
            emailCopyDays: EMAIL_COPY_RETENTION_DAYS,
            aiUsageMonths: AI_USAGE_PERSON_LINK_MONTHS,
            directConversationMonths: DIRECT_CONVERSATION_RETENTION_MONTHS,
            noticeScoreDays: NOTICE_SCORE_RETENTION_DAYS,
        },
    });
    return result;
}

/** The executor's shape. */
export async function runPersonalDataRetentionJob(
    payload: PersonalDataRetentionPayload = {},
): Promise<{ result: JobRunResult }> {
    const jobRunId = `pdr-${randomUUID()}`;
    const startedAt = new Date();
    const r = await runPersonalDataRetention({ dryRun: payload.dryRun });
    const touched = r.sessions + r.emailCopies + r.aiUsage + r.hiddenConversations + r.hiddenFacts
        + r.directConversations + r.noticeScores;
    const actioned = r.enforced.reduce((sum, k) => sum + r[k], 0);
    const completedAt = new Date();
    return {
        result: {
            jobName: 'personal-data-retention',
            jobRunId,
            // A failed kind fails the run, after every other kind has run.
            success: r.failed.length === 0,
            startedAt: startedAt.toISOString(),
            completedAt: completedAt.toISOString(),
            durationMs: completedAt.getTime() - startedAt.getTime(),
            itemsScanned: touched,
            itemsActioned: actioned,
            itemsSkipped: 0,
            details: { ...r },
        },
    };
}
