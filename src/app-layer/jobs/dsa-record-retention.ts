/**
 * DSA trust & safety record retention (#3676; owner ruling 2026-12-21: six years).
 *
 * `ContentReport`, `ReportSnapshot`, `NoticeScore`, `ModerationAction` and
 * `StatementOfReasons` survive a person's erasure under GDPR Art 17(3)(b),
 * because the DSA requires an auditable record of what was reported and what
 * was done (P5.6). A legal-obligation basis still needs an END, and the owner
 * set it at six years. This sweep is that end. Nothing can be eligible before
 * late 2032.
 *
 * ## The unit is a CASE, never a row
 *
 * The five tables have no foreign keys between them. A notice, every action
 * taken on it (a removal AND a later restoration both carry its `reportId`),
 * every statement of reasons about those actions, its snapshot and its shadow
 * score are one record of one matter, and deleting part of it would leave a
 * decision without its notice, or a statement without its decision. So:
 *
 *   - a REPORT CASE is a notice plus everything hanging off it. It is deleted
 *     only when the notice, every action on it and every statement on those
 *     actions are all past the cutoff;
 *   - an ACTION CASE is an action with no notice (a threshold auto-hide, or an
 *     action whose notice is already gone) plus its statements, on the same
 *     rule.
 *
 * Each case kind is deleted by ONE SQL statement of data-modifying CTEs, so the
 * selection and every delete see one snapshot and commit together: a failure
 * in any one delete leaves every case whole. The hold conditions are
 * `NOT EXISTS` inside that statement rather than a list read beforehand, so no
 * truncated read can let a young statement through, and a held case never
 * occupies the batch.
 *
 * ## Held by default, and counted (the owner rules on the permanent rule)
 *
 * Past the cutoff but NOT deleted, and logged as a warning with a count:
 *
 *   - **undecided** — a notice still RECEIVED or TRIAGED;
 *   - **undelivered** — a case with a statement of reasons that was never
 *     delivered (including one that failed terminally);
 *   - **in force** — a removal whose content is still hidden, an auto-hide
 *     still hiding its post, a channel ban whose person is still banned from
 *     that channel (#3785), or a suspension or termination whose account is
 *     still suspended. A proactive action (`subjectKind` ACCOUNT) names the
 *     person as its subject, so that is read. An account action taken on a
 *     notice names the CONTENT as its subject, and the person is recorded only
 *     as the statement's recipient; such an action with NO statement is
 *     treated as in force, because it cannot be shown not to be. Lifting a
 *     suspension clears `suspendedAt`, so a lifted case becomes deletable.
 *
 * ## The saved photo or voice note goes with its case (#3758, part 2)
 *
 * A file cannot be deleted inside a SQL statement, so it goes FIRST, and only a
 * case whose file is gone is then deleted. A row removed before its file would
 * leave a photo of a private conversation in storage with nothing that says
 * where it is. A file that cannot be deleted keeps its case for the next run
 * (`held.mediaNotDeleted`); deleting one twice is harmless. Notices about one
 * item share a copy (`mediaCopyTarget`), so it stays while any other notice
 * names it.
 *
 * Six CALENDAR years, not 6 × 365 days. Runs on the base client (the tables
 * are tenantless and bypass-only under RLS) and reads ids, timestamps and
 * states only, never an encrypted column. One batch per case kind per DAILY
 * run, so there is no loop of reads; a backlog drains over days. The
 * `PlatformAuditLog` `moderation` chain is NOT touched: it is hash-chained and
 * carries no rationale or body (#1619).
 *
 * @module app-layer/jobs/dsa-record-retention
 */
import { Prisma } from '@prisma/client';
import { prisma as defaultPrisma } from '@/lib/prisma';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { getStorageProvider } from '@/lib/storage';
import { storageErrorCode } from '@/lib/storage/error-code';

/**
 * How long a DSA trust & safety record is kept: six years (owner, 2026-12-21).
 * **The single source of truth** for the period; the privacy notice renders it
 * from here once its wording is approved.
 */
export const DSA_RECORD_RETENTION_YEARS = 6;

/** Cases per kind per run. */
export const DSA_RETENTION_BATCH = 500;

/** The instant `years` calendar years before `now`. */
export function dsaRetentionCutoff(now: Date, years = DSA_RECORD_RETENTION_YEARS): Date {
    const cutoff = new Date(now.getTime());
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - years);
    return cutoff;
}

export interface DsaRecordRetentionOptions {
    now?: Date;
    dryRun?: boolean;
    db?: typeof defaultPrisma;
    years?: number;
    batch?: number;
}

export interface DsaRecordRetentionResult {
    reports: number;
    snapshots: number;
    scores: number;
    actions: number;
    statements: number;
    /** Saved photos and voice notes deleted from storage. */
    media: number;
    /** Past the cutoff and deliberately kept — see the module docblock. */
    held: { undecided: number; undelivered: number; inForce: number; mediaNotDeleted: number };
    dryRun: boolean;
}

// ── SQL fragments. `a` is a "ModerationAction" alias throughout. ──
//
// `<` for "past the cutoff" and `>=` for "young": a row exactly AT the cutoff
// is still inside the window.

/** A statement on action `a` that is young or was never delivered. */
const statementHolds = (cutoff: Date) => Prisma.sql`EXISTS (
    SELECT 1 FROM "StatementOfReasons" s
    WHERE s."actionId" = a.id
      AND (s."createdAt" >= ${cutoff} OR s."deliveredAt" IS NULL)
)`;

/** Action `a` is a decision still in effect. */
const inForce = Prisma.sql`(
    (a."actionKind"::text = 'CONTENT_REMOVED' AND (
        (a."subjectKind"::text = 'LISTING' AND EXISTS (SELECT 1 FROM "ExchangeListing" x
            WHERE x.id = a."subjectId" AND x."removedByModerationAt" IS NOT NULL))
     OR (a."subjectKind"::text = 'MESSAGE' AND EXISTS (SELECT 1 FROM "ExchangeMessage" x
            WHERE x.id = a."subjectId" AND x."removedByModerationAt" IS NOT NULL))
     OR (a."subjectKind"::text = 'CHANNEL_POST' AND EXISTS (SELECT 1 FROM "ChannelPost" x
            WHERE x.id = a."subjectId" AND x."removedByModerationAt" IS NOT NULL))
    ))
 OR (a."actionKind"::text = 'CONTENT_AUTO_HIDDEN' AND EXISTS (SELECT 1 FROM "ChannelPost" x
        WHERE x.id = a."subjectId" AND x."autoHiddenAt" IS NOT NULL))
 OR (a."actionKind"::text = 'CHANNEL_BANNED' AND EXISTS (SELECT 1 FROM "ChannelPost" x
        JOIN "ChannelMembership" m ON m."channelId" = x."channelId" AND m."userId" = x."authorUserId"
        -- An erased person keeps a pseudonymised row with its ban on it. There is
        -- no account left to hold the case for.
        JOIN "User" u ON u.id = m."userId"
        WHERE x.id = a."subjectId" AND m."bannedAt" IS NOT NULL
          -- A ban lifted since is not the one in force, whatever came later.
          AND NOT EXISTS (SELECT 1 FROM "ModerationAction" l JOIN "ChannelPost" y ON y.id = l."subjectId"
                WHERE l."actionKind"::text = 'CHANNEL_BAN_LIFTED' AND l."createdAt" >= a."createdAt"
                  AND y."channelId" = x."channelId" AND y."authorUserId" = x."authorUserId")))
 OR (a."actionKind"::text IN ('ACCOUNT_SUSPENDED', 'ACCOUNT_TERMINATED') AND (
        -- A proactive account action names the person as its subject.
        (a."subjectKind"::text = 'ACCOUNT' AND EXISTS (SELECT 1 FROM "User" u
            WHERE u.id = a."subjectId" AND u."suspendedAt" IS NOT NULL))
        -- An account action taken on a notice names CONTENT as its subject; the
        -- person is recorded only as the statement's recipient.
     OR (a."subjectKind"::text <> 'ACCOUNT' AND (
            NOT EXISTS (SELECT 1 FROM "StatementOfReasons" s WHERE s."actionId" = a.id)
         OR EXISTS (SELECT 1 FROM "StatementOfReasons" s JOIN "User" u ON u.id = s."recipientUserId"
                WHERE s."actionId" = a.id AND u."suspendedAt" IS NOT NULL)))))
)`;

/** Report `r` is past the cutoff, decided, and nothing about it holds it. */
const reportCaseEligible = (cutoff: Date) => Prisma.sql`
    r."createdAt" < ${cutoff}
    AND r."status"::text IN ('ACTIONED', 'REJECTED')
    AND NOT EXISTS (SELECT 1 FROM "ModerationAction" a WHERE a."reportId" = r.id
        AND (a."createdAt" >= ${cutoff} OR ${statementHolds(cutoff)} OR ${inForce}))
    AND NOT EXISTS (SELECT 1 FROM "ReportSnapshot" sn WHERE sn."reportId" = r.id AND sn."capturedAt" >= ${cutoff})
    AND NOT EXISTS (SELECT 1 FROM "NoticeScore" ns WHERE ns."reportId" = r.id AND ns."createdAt" >= ${cutoff})`;

/** Action `a` has no notice (or its notice is gone) and nothing holds it. */
const actionCaseEligible = (cutoff: Date) => Prisma.sql`
    (a."reportId" IS NULL OR NOT EXISTS (SELECT 1 FROM "ContentReport" r WHERE r.id = a."reportId"))
    AND a."createdAt" < ${cutoff}
    AND NOT ${statementHolds(cutoff)}
    AND NOT ${inForce}`;

/** Every saved file of report `r` is dealt with: it had none, or it is in `cleared`. */
const mediaCleared = (cleared: string[]) => Prisma.sql`NOT EXISTS (
    SELECT 1 FROM "ReportSnapshot" sn
    WHERE sn."reportId" = r.id AND sn."mediaKey" IS NOT NULL AND r.id <> ALL(${cleared}::text[]))`;

/**
 * Delete the files of the cases this run will delete, and answer with the ids
 * of the cases whose files are all gone (or still named by another notice).
 */
async function clearCaseMedia(
    db: typeof defaultPrisma,
    cutoff: Date,
    batch: number,
    dryRun: boolean,
): Promise<{ cleared: string[]; deleted: number; failedCases: number }> {
    const files = await db.$queryRaw<{ mediaKey: string; reportIds: string[]; shared: boolean }[]>(Prisma.sql`
        WITH cases AS (
            SELECT r.id FROM "ContentReport" r
            WHERE ${reportCaseEligible(cutoff)}
              AND EXISTS (SELECT 1 FROM "ReportSnapshot" sn WHERE sn."reportId" = r.id AND sn."mediaKey" IS NOT NULL)
            ORDER BY r."createdAt" LIMIT ${batch})
        SELECT sn."mediaKey", array_agg(DISTINCT sn."reportId") AS "reportIds",
               EXISTS (SELECT 1 FROM "ReportSnapshot" o
                       WHERE o."mediaKey" = sn."mediaKey" AND o."reportId" NOT IN (SELECT id FROM cases)) AS shared
        FROM "ReportSnapshot" sn
        WHERE sn."reportId" IN (SELECT id FROM cases) AND sn."mediaKey" IS NOT NULL
        GROUP BY sn."mediaKey"`);

    const cases = new Set(files.flatMap((f) => f.reportIds));
    const failed = new Set<string>();
    let deleted = 0;
    for (const file of files) {
        if (file.shared) continue;
        try {
            if (!dryRun) await getStorageProvider().delete(file.mediaKey);
            deleted += 1;
        } catch (err) {
            for (const reportId of file.reportIds) failed.add(reportId);
            logger.error('dsa record retention: a saved file could not be deleted', {
                component: 'job',
                reportIds: file.reportIds,
                error: storageErrorCode(err),
            });
        }
    }
    return { cleared: [...cases].filter((id) => !failed.has(id)), deleted, failedCases: failed.size };
}

type Counts = { reports: bigint; snapshots: bigint; scores: bigint; actions: bigint; statements: bigint };

export async function runDsaRecordRetention(
    options: DsaRecordRetentionOptions = {},
): Promise<DsaRecordRetentionResult> {
    return runJob('dsa-record-retention', async () => {
        const db = options.db ?? defaultPrisma;
        const now = options.now ?? new Date();
        const dryRun = options.dryRun ?? false;
        const batch = options.batch ?? DSA_RETENTION_BATCH;
        const cutoff = dsaRetentionCutoff(now, options.years);

        const media = await clearCaseMedia(db, cutoff, batch, dryRun);

        const reportCases = Prisma.sql`SELECT r.id FROM "ContentReport" r
            WHERE ${reportCaseEligible(cutoff)} AND ${mediaCleared(media.cleared)} ORDER BY r."createdAt" LIMIT ${batch}`;
        const actionCases = Prisma.sql`SELECT a.id FROM "ModerationAction" a
            WHERE ${actionCaseEligible(cutoff)} ORDER BY a."createdAt" LIMIT ${batch}`;

        // ONE statement per case kind: selection and deletes share a snapshot
        // and commit or fail together. A dry run runs the SAME selection and
        // counts instead of deleting, so its figures are what a real run does.
        const reportSql = dryRun
            ? Prisma.sql`WITH cases AS (${reportCases}),
                acts AS (SELECT id FROM "ModerationAction" WHERE "reportId" IN (SELECT id FROM cases))
              SELECT (SELECT count(*) FROM cases) AS reports,
                     (SELECT count(*) FROM "ReportSnapshot" WHERE "reportId" IN (SELECT id FROM cases)) AS snapshots,
                     (SELECT count(*) FROM "NoticeScore" WHERE "reportId" IN (SELECT id FROM cases)) AS scores,
                     (SELECT count(*) FROM acts) AS actions,
                     (SELECT count(*) FROM "StatementOfReasons" WHERE "actionId" IN (SELECT id FROM acts)) AS statements`
            : Prisma.sql`WITH cases AS (${reportCases}),
                acts AS (SELECT id FROM "ModerationAction" WHERE "reportId" IN (SELECT id FROM cases)),
                d_st AS (DELETE FROM "StatementOfReasons" WHERE "actionId" IN (SELECT id FROM acts) RETURNING 1),
                d_act AS (DELETE FROM "ModerationAction" WHERE id IN (SELECT id FROM acts) RETURNING 1),
                d_sn AS (DELETE FROM "ReportSnapshot" WHERE "reportId" IN (SELECT id FROM cases) RETURNING 1),
                d_sc AS (DELETE FROM "NoticeScore" WHERE "reportId" IN (SELECT id FROM cases) RETURNING 1),
                d_r AS (DELETE FROM "ContentReport" WHERE id IN (SELECT id FROM cases) RETURNING 1)
              SELECT (SELECT count(*) FROM d_r) AS reports, (SELECT count(*) FROM d_sn) AS snapshots,
                     (SELECT count(*) FROM d_sc) AS scores, (SELECT count(*) FROM d_act) AS actions,
                     (SELECT count(*) FROM d_st) AS statements`;
        const actionSql = dryRun
            ? Prisma.sql`WITH acts AS (${actionCases})
              SELECT 0::bigint AS reports, 0::bigint AS snapshots, 0::bigint AS scores,
                     (SELECT count(*) FROM acts) AS actions,
                     (SELECT count(*) FROM "StatementOfReasons" WHERE "actionId" IN (SELECT id FROM acts)) AS statements`
            : Prisma.sql`WITH acts AS (${actionCases}),
                d_st AS (DELETE FROM "StatementOfReasons" WHERE "actionId" IN (SELECT id FROM acts) RETURNING 1),
                d_act AS (DELETE FROM "ModerationAction" WHERE id IN (SELECT id FROM acts) RETURNING 1)
              SELECT 0::bigint AS reports, 0::bigint AS snapshots, 0::bigint AS scores,
                     (SELECT count(*) FROM d_act) AS actions, (SELECT count(*) FROM d_st) AS statements`;

        // Report cases FIRST. Run the other way round, an action on a notice
        // deleted later in the same run is never an action case, so the order
        // only matters for a dry run's count, which then matches a real run.
        const [r] = await db.$queryRaw<Counts[]>(reportSql);
        const [a] = await db.$queryRaw<Counts[]>(actionSql);

        // What was kept on purpose. Counts only, as a reading for the owner.
        const [held] = await db.$queryRaw<{ undecided: bigint; undelivered: bigint; inForce: bigint }[]>(Prisma.sql`
            SELECT
              (SELECT count(*) FROM "ContentReport" r
                 WHERE r."createdAt" < ${cutoff} AND r."status"::text IN ('RECEIVED', 'TRIAGED')) AS undecided,
              (SELECT count(*) FROM "ModerationAction" a
                 WHERE a."createdAt" < ${cutoff} AND EXISTS (SELECT 1 FROM "StatementOfReasons" s
                   WHERE s."actionId" = a.id AND s."deliveredAt" IS NULL)) AS undelivered,
              (SELECT count(*) FROM "ModerationAction" a
                 WHERE a."createdAt" < ${cutoff} AND ${inForce}) AS "inForce"
        `);

        const result: DsaRecordRetentionResult = {
            reports: Number(r?.reports ?? 0) + Number(a?.reports ?? 0),
            snapshots: Number(r?.snapshots ?? 0),
            scores: Number(r?.scores ?? 0),
            actions: Number(r?.actions ?? 0) + Number(a?.actions ?? 0),
            statements: Number(r?.statements ?? 0) + Number(a?.statements ?? 0),
            media: media.deleted,
            held: {
                undecided: Number(held?.undecided ?? 0),
                undelivered: Number(held?.undelivered ?? 0),
                inForce: Number(held?.inForce ?? 0),
                mediaNotDeleted: media.failedCases,
            },
            dryRun,
        };

        logger.info(dryRun ? 'dsa record retention dry run' : 'dsa record retention sweep complete', {
            component: 'job',
            ...result,
            years: options.years ?? DSA_RECORD_RETENTION_YEARS,
        });
        if (Object.values(result.held).some((n) => n > 0)) {
            logger.warn('dsa record retention: records past six years were kept', {
                component: 'job',
                ...result.held,
            });
        }
        return result;
    });
}
