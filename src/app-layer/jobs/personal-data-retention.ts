/**
 * Personal-data retention for what is not a farm record (owner rulings
 * 2026-12-22). Daily, and a DRY RUN until the owner turns it on.
 *
 * Four kinds, each its own bounded statement:
 *
 *   - **sessions** — `UserSession` rows (IP address, user agent, last
 *     activity) `SESSION_RETENTION_DAYS` after the session ENDED: revoked, or
 *     expired. A session still live is never touched, whatever its age;
 *     `revokedAt IS NULL AND expiresAt > now` cannot match the predicate.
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
 */
import { randomUUID } from 'node:crypto';

import { Prisma } from '@prisma/client';
import { prisma as defaultPrisma } from '@/lib/prisma';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { logger } from '@/lib/observability/logger';
import {
    AI_USAGE_PERSON_LINK_MONTHS,
    EMAIL_COPY_RETENTION_DAYS,
    SESSION_RETENTION_DAYS,
} from '@/lib/privacy/retention-periods';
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
} as const;

/**
 * Each kind's switch, read with a LITERAL key: the flag guard requires an
 * operator to be able to find the flag that gates a job by reading it, which
 * an index into `RETENTION_FLAGS` defeats. The literals and that map name the
 * same keys; the integration test drives the switches through the map.
 */
async function retentionSwitches(): Promise<Record<Kind, boolean>> {
    const [sessions, emailCopies, aiUsage, tombstones] = await Promise.all([
        isFeatureEnabled('privacy.retention-sessions', null),
        isFeatureEnabled('privacy.retention-email-copies', null),
        isFeatureEnabled('privacy.retention-ai-usage', null),
        isFeatureEnabled('privacy.retention-assistant-tombstones', null),
    ]);
    return { sessions, emailCopies, aiUsage, hiddenConversations: tombstones, hiddenFacts: tombstones };
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows per statement. */
const CHUNK = 5_000;
/** Statements per kind per run. */
const MAX_CHUNKS = 20;

export interface RetentionCutoffs {
    sessions: Date;
    emailCopies: Date;
    aiUsage: Date;
}

export function retentionCutoffs(now: Date): RetentionCutoffs {
    const aiUsage = new Date(now.getTime());
    aiUsage.setUTCMonth(aiUsage.getUTCMonth() - AI_USAGE_PERSON_LINK_MONTHS);
    return {
        sessions: new Date(now.getTime() - SESSION_RETENTION_DAYS * DAY_MS),
        emailCopies: new Date(now.getTime() - EMAIL_COPY_RETENTION_DAYS * DAY_MS),
        aiUsage,
    };
}

/** The rows each kind selects. Shared by the count and the write. */
function predicates(c: RetentionCutoffs) {
    return {
        sessions: Prisma.sql`(
            ("revokedAt" IS NOT NULL AND "revokedAt" < ${c.sessions})
            OR ("revokedAt" IS NULL AND "expiresAt" < ${c.sessions})
        )`,
        emailCopies: Prisma.sql`(
            ("status" = 'SENT' AND COALESCE("sentAt", "sendAfter", "createdAt") < ${c.emailCopies})
            OR ("status" = 'FAILED' AND GREATEST("createdAt", "sendAfter") < ${c.emailCopies})
        )`,
        aiUsage: Prisma.sql`("userId" IS NOT NULL AND "createdAt" < ${c.aiUsage})`,
        hiddenConversations: Prisma.sql`("deletedAt" IS NOT NULL)`,
        hiddenFacts: Prisma.sql`("deletedAt" IS NOT NULL)`,
    };
}

type Kind = keyof ReturnType<typeof predicates>;

const TABLE: Record<Kind, string> = {
    sessions: 'UserSession',
    emailCopies: 'NotificationOutbox',
    aiUsage: 'AiUsageEvent',
    hiddenConversations: 'AssistantConversation',
    hiddenFacts: 'AssistantMemoryFact',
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
    /** Kinds that hit the per-run cap and have more to do tomorrow. */
    reachedCap: Kind[];
}

export interface PersonalDataRetentionOptions {
    now?: Date;
    db?: typeof defaultPrisma;
    /** Force a dry run. Cannot force enforcement: only the flag can. */
    dryRun?: boolean;
    chunk?: number;
    maxChunks?: number;
}

async function countKind(db: typeof defaultPrisma, kind: Kind, where: Prisma.Sql): Promise<number> {
    const rows = await db.$queryRaw<{ n: bigint }[]>(
        Prisma.sql`SELECT count(*)::bigint AS n FROM ${Prisma.raw(`"${TABLE[kind]}"`)} WHERE ${where}`,
    );
    return Number(rows[0]?.n ?? 0);
}

async function applyKind(
    db: typeof defaultPrisma, kind: Kind, where: Prisma.Sql, chunk: number, maxChunks: number,
): Promise<{ n: number; capped: boolean }> {
    const table = Prisma.raw(`"${TABLE[kind]}"`);
    let n = 0;
    for (let i = 0; i < maxChunks; i++) {
        const changed = kind === 'aiUsage'
            ? await db.$executeRaw(Prisma.sql`
                UPDATE ${table} SET "userId" = NULL
                WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${chunk})`)
            : await db.$executeRaw(Prisma.sql`
                DELETE FROM ${table}
                WHERE id IN (SELECT id FROM ${table} WHERE ${where} LIMIT ${chunk})`);
        n += changed;
        if (changed < chunk) return { n, capped: false };
    }
    return { n, capped: true };
}

export async function runPersonalDataRetention(
    opts: PersonalDataRetentionOptions = {},
): Promise<PersonalDataRetentionResult> {
    const db = opts.db ?? defaultPrisma;
    const now = opts.now ?? new Date();
    const chunk = opts.chunk ?? CHUNK;
    const maxChunks = opts.maxChunks ?? MAX_CHUNKS;
    const where = predicates(retentionCutoffs(now));

    const result: PersonalDataRetentionResult = {
        dryRun: true,
        enforced: [],
        sessions: 0, emailCopies: 0, aiUsage: 0, hiddenConversations: 0, hiddenFacts: 0,
        reachedCap: [],
    };
    // A payload can only make it safer: with `dryRun` the flags are not read.
    const switches = opts.dryRun === true ? null : await retentionSwitches();
    for (const kind of Object.keys(where) as Kind[]) {
        const enforce = switches?.[kind] === true;
        if (!enforce) {
            result[kind] = await countKind(db, kind, where[kind]);
            continue;
        }
        const { n, capped } = await applyKind(db, kind, where[kind], chunk, maxChunks);
        result.enforced.push(kind);
        result.dryRun = false;
        result[kind] = n;
        if (capped) result.reachedCap.push(kind);
    }

    logger.info(result.dryRun ? 'personal-data-retention.dry_run' : 'personal-data-retention.applied', {
        component: 'personal-data-retention',
        ...result,
        periods: {
            sessionDays: SESSION_RETENTION_DAYS,
            emailCopyDays: EMAIL_COPY_RETENTION_DAYS,
            aiUsageMonths: AI_USAGE_PERSON_LINK_MONTHS,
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
    const touched = r.sessions + r.emailCopies + r.aiUsage + r.hiddenConversations + r.hiddenFacts;
    const actioned = r.enforced.reduce((sum, k) => sum + r[k], 0);
    const completedAt = new Date();
    return {
        result: {
            jobName: 'personal-data-retention',
            jobRunId,
            success: true,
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
