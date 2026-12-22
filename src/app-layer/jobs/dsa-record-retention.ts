/**
 * DSA trust & safety record retention (#3676; owner ruling 2026-12-21: six years).
 *
 * `ContentReport`, `ReportSnapshot`, `NoticeScore`, `ModerationAction` and
 * `StatementOfReasons` survive a person's erasure under GDPR Art 17(3)(b),
 * because the DSA requires an auditable record of what was reported and what
 * was done (P5.6). A legal-obligation basis still needs an END, and the owner
 * set it at six years. This sweep is that end.
 *
 * ## A record goes only when everything about it is old
 *
 * The five tables carry no foreign keys between them, so deleting in the wrong
 * order would leave a statement pointing at an action that no longer exists —
 * the record of a decision with the decision gone. So:
 *
 *   1. an ACTION goes when it AND every statement of reasons about it are past
 *      the window (a statement queued later is younger, and holds its action);
 *      its statements go with it;
 *   2. a REPORT goes when it is past the window AND no action about it is left
 *      (a young action holds its report); its snapshots and its shadow score go
 *      with it.
 *
 * Each step is one transaction, so a crash leaves either the whole record or
 * none of it. Batched and capped per run; the queue IS "older than the window",
 * so tomorrow's run continues where today's stopped.
 *
 * Six CALENDAR years, not 6 × 365 days: a reader told "six years" counts on
 * the calendar. Runs on the base client (the tables are tenantless and
 * bypass-only under RLS) and reads ids and timestamps only, never an encrypted
 * column.
 *
 * The `PlatformAuditLog` `moderation` chain is NOT touched: its entries are
 * hash-chained and carry no rationale or body (#1619), and rewriting a chain
 * breaks verification for every later entry.
 *
 * @module app-layer/jobs/dsa-record-retention
 */
import { prisma as defaultPrisma } from '@/lib/prisma';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';

/**
 * How long a DSA trust & safety record is kept: six years (owner, 2026-12-21).
 * **The single source of truth** for the period; the privacy notice renders it
 * from here once its wording is approved.
 */
export const DSA_RECORD_RETENTION_YEARS = 6;

const BATCH = 500;
const MAX_BATCHES = 20;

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
}

export interface DsaRecordRetentionResult {
    actions: number;
    statements: number;
    reports: number;
    snapshots: number;
    scores: number;
    dryRun: boolean;
}

export async function runDsaRecordRetention(
    options: DsaRecordRetentionOptions = {},
): Promise<DsaRecordRetentionResult> {
    return runJob('dsa-record-retention', async () => {
        const db = options.db ?? defaultPrisma;
        const now = options.now ?? new Date();
        const dryRun = options.dryRun ?? false;
        const cutoff = dsaRetentionCutoff(now, options.years);
        const result: DsaRecordRetentionResult = {
            actions: 0, statements: 0, reports: 0, snapshots: 0, scores: 0, dryRun,
        };

        // A dry run deletes nothing, so step 2 must treat the actions step 1
        // WOULD delete as gone, or its counts would understate a real run.
        const wouldDelete = new Set<string>();

        // ── 1. actions whose every statement is also past the window ──
        // `lt`, never `lte`: a record exactly at the boundary is still inside it.
        for (let batch = 0; batch < MAX_BATCHES; batch++) {
            const actions = await db.moderationAction.findMany({
                where: { createdAt: { lt: cutoff } },
                select: { id: true },
                orderBy: { createdAt: 'asc' },
                take: BATCH,
                skip: dryRun ? batch * BATCH : 0,
            });
            if (actions.length === 0) break;
            const ids = actions.map((a) => a.id);
            const young = await db.statementOfReasons.findMany({
                where: { actionId: { in: ids }, createdAt: { gte: cutoff } },
                select: { actionId: true },
                take: ids.length,
            });
            const held = new Set(young.map((s) => s.actionId));
            const doomed = ids.filter((id) => !held.has(id));

            if (dryRun) {
                for (const id of doomed) wouldDelete.add(id);
                result.actions += doomed.length;
                result.statements += await db.statementOfReasons.count({ where: { actionId: { in: doomed } } });
            } else if (doomed.length > 0) {
                const [s, a] = await db.$transaction([
                    db.statementOfReasons.deleteMany({ where: { actionId: { in: doomed } } }),
                    db.moderationAction.deleteMany({ where: { id: { in: doomed } } }),
                ]);
                result.statements += s.count;
                result.actions += a.count;
            }
            // Every row in this batch was held: a later batch cannot be freed
            // by this run, and re-reading the same held rows would not end.
            if (actions.length < BATCH || doomed.length === 0) break;
        }

        // ── 2. reports past the window with no action left about them ──
        for (let batch = 0; batch < MAX_BATCHES; batch++) {
            const reports = await db.contentReport.findMany({
                where: { createdAt: { lt: cutoff } },
                select: { id: true },
                orderBy: { createdAt: 'asc' },
                take: BATCH,
                skip: dryRun ? batch * BATCH : 0,
            });
            if (reports.length === 0) break;
            const ids = reports.map((r) => r.id);
            const acted = await db.moderationAction.findMany({
                where: { reportId: { in: ids } },
                select: { id: true, reportId: true },
                take: ids.length * 10,
            });
            const held = new Set(acted.filter((a) => !wouldDelete.has(a.id)).map((a) => a.reportId));
            const doomed = ids.filter((id) => !held.has(id));

            if (dryRun) {
                result.reports += doomed.length;
                result.snapshots += await db.reportSnapshot.count({ where: { reportId: { in: doomed } } });
                result.scores += await db.noticeScore.count({ where: { reportId: { in: doomed } } });
            } else if (doomed.length > 0) {
                const [sn, sc, r] = await db.$transaction([
                    db.reportSnapshot.deleteMany({ where: { reportId: { in: doomed } } }),
                    db.noticeScore.deleteMany({ where: { reportId: { in: doomed } } }),
                    db.contentReport.deleteMany({ where: { id: { in: doomed } } }),
                ]);
                result.snapshots += sn.count;
                result.scores += sc.count;
                result.reports += r.count;
            }
            if (reports.length < BATCH || doomed.length === 0) break;
        }

        logger.info(dryRun ? 'dsa record retention dry run' : 'dsa record retention sweep complete', {
            component: 'job',
            ...result,
            years: options.years ?? DSA_RECORD_RETENTION_YEARS,
        });
        return result;
    });
}
