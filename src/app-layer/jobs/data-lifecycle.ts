/**
 * Data Lifecycle Jobs — Purge & Retention Enforcement
 *
 * Provides:
 *   1. purgeSoftDeletedOlderThan  — bulk purge soft-deleted records across all models
 *   2. purgeExpiredEvidenceOlderThan — hard-delete archived evidence past grace period
 *   3. runRetentionSweep — cross-model sweep that marks expired records
 *   4. purgeIntegrationWebhookEvents — delete webhook receipts older than 30 days
 *
 * All operations are:
 *   - Tenant-scoped (never cross-tenant in one pass)
 *   - Auditable (emit audit events)
 *   - Idempotent (safe to re-run)
 *   - Conservative defaults (90-day soft-delete grace, 365-day evidence purge)
 *
 * Usage:
 *   import { purgeSoftDeletedOlderThan, purgeExpiredEvidenceOlderThan, runRetentionSweep }
 *       from '@/app-layer/jobs/data-lifecycle';
 */
import { Prisma } from '@prisma/client';
import { purgeEvidenceBytes } from '@/app-layer/usecases/evidence-bytes';
import { appendAuditEntry } from '@/lib/audit/audit-writer';
import { prisma as defaultPrisma } from '@/lib/prisma';
import { SOFT_DELETE_MODELS, withDeleted } from '@/lib/soft-delete';
import { HARVEST_REVERSAL_PREFIX, USE_REVERSAL_PREFIX } from '@/lib/inventory/use-keys';
import { runJob } from '@/lib/observability/job-runner';
import { FARM_MEDIA_DOMAIN } from '@/lib/public-profile/farm-media';
import { logger } from '@/lib/observability/logger';

/** Minimal delegate interface for dynamic model access by string key */
interface ModelDelegate {
    findMany(args: object): Promise<Array<{ id: string; tenantId: string }>>;
    update(args: object): Promise<unknown>;
}

// ─── Constants ──────────────────────────────────────────────────────

/** Default: soft-deleted records older than 90 days are eligible for purge */
export const DEFAULT_SOFT_DELETE_GRACE_DAYS = 90;

/** Default: archived evidence older than 365 days is eligible for hard purge */
export const DEFAULT_EVIDENCE_PURGE_DAYS = 365;

/**
 * A webhook receipt is a debugging aid holding a third party's payload in
 * plaintext JSON. Thirty days covers any investigation and is a floor as well
 * as a default, which is why the purge takes no option to shorten it.
 */
export const WEBHOOK_EVENT_RETENTION_DAYS = 30;

/** Models that support retentionUntil-based sweep.
 * Asset dropped its `retentionUntil` column in the agricultural-assets
 * rework (data-retention is an information-asset concept, not a machine
 * one), so it is no longer swept. */
// Models the retention sweep walks. NOT the same set as
// SOFT_DELETE_MODELS: every entry here must carry a `retentionUntil`
// column, because the loop below filters on it — a model without one
// would throw at `findMany`. All four below have it (verified against
// prisma/schema/).
//
// This list had drifted twice over: it still named `Risk`, dead since the
// risk-register uproot, and Practice / Policy / Vendor, removed by the GRC
// teardown. Nothing failed, because a model that no longer exists just
// resolves to no delegate and hits the `continue` on the next line.
const RETENTION_MODELS = [
    'Evidence', 'FileRecord', 'Task',
    // Grain marketing contracts hold commercial terms (encrypted) and a
    // counterparty name, so they are exactly the kind of row a retention
    // policy exists for. The column was already there; nothing swept it.
    'Contract',
] as const;

// ─── Types ──────────────────────────────────────────────────────────

export interface PurgeOptions {
    tenantId?: string;
    dryRun?: boolean;
    now?: Date;
    db?: typeof defaultPrisma; // injectable PrismaClient for testing
}

export interface PurgeSoftDeletedOptions extends PurgeOptions {
    /** Records soft-deleted more than this many days ago are eligible. Default: 90 */
    graceDays?: number;
}

export interface PurgeExpiredEvidenceOptions extends PurgeOptions {
    /** Archived evidence older than this many days is eligible. Default: 365 */
    graceDays?: number;
}

export interface PurgeResult {
    model: string;
    scanned: number;
    purged: number;
    /** Left in place because another record still points at them. */
    stillReferenced?: number;
    dryRun: boolean;
}

export interface RetentionSweepResult {
    model: string;
    scanned: number;
    expired: number;
}

/** The database refused a delete because another row points at this one. */
function isStillReferenced(err: unknown): boolean {
    const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
    return code === 'P2003' || (code === 'P2010' && /\b(23503|23001)\b/.test(String(message)));
}

/**
 * Delete one row for good and record it, in one transaction.
 *
 * The DATA_PURGED entry is the only trace an irreversible delete leaves, so it
 * goes through the hash chain like every other entry — a row inserted beside
 * the chain is one that verification cannot vouch for — and it commits with
 * the delete or not at all.
 */
async function purgeRow(
    db: typeof defaultPrisma,
    model: string,
    record: { id: string; tenantId: string },
    details: Record<string, unknown>,
): Promise<void> {
    await db.$transaction(async (tx) => {
        // Which machines did the task is part of the task, and that link alone
        // would keep both of them for ever.
        if (model === 'Task') await tx.taskAsset.deleteMany({ where: { taskId: record.id, tenantId: record.tenantId } });
        await tx.$executeRawUnsafe(`DELETE FROM "${model}" WHERE "id" = $1`, record.id);
        await appendAuditEntry(
            {
                tenantId: record.tenantId,
                userId: null,
                actorType: 'SYSTEM',
                action: 'DATA_PURGED',
                entity: model,
                entityId: record.id,
                details: JSON.stringify(details),
            },
            tx,
            { onCallerTransaction: true },
        );
    });
}

/**
 * Which of these tasks have a line whose stock movement still stands.
 *
 * The line is the only thing that says WHICH FIELD the stock went to: deleting
 * the task takes its lines, and the ledger row survives with no field. A recall
 * of that lot would then miss the field, and the field's next harvest. Deleting
 * a task gives its uses back, and a movement that was given back no longer
 * counts; what is left is work deleted before that, or a harvest in stock.
 * Matched through the entry, or the ledger's dedup key when no entry names the
 * line.
 */
async function tasksWithStockMovements(db: typeof defaultPrisma, taskIds: string[]): Promise<Set<string>> {
    if (taskIds.length === 0) return new Set();
    const rows = await db.$queryRaw<{ taskId: string }[]>(Prisma.sql`
        WITH line AS (
            SELECT op."id", op."taskId", op."tenantId"
              FROM "OperationParcel" op
             WHERE op."taskId" = ANY(${taskIds})
        ), moved AS (
            SELECT line."taskId", st."id", st."tenantId", st."type", st."quantityDelta"
              FROM line
              JOIN "LogEntry" le ON le."operationParcelId" = line."id" AND le."tenantId" = line."tenantId"
              JOIN "StockTransaction" st ON st."logEntryId" = le."id" AND st."tenantId" = le."tenantId"
             UNION
            SELECT line."taskId", st."id", st."tenantId", st."type", st."quantityDelta"
              FROM line
              JOIN "StockTransaction" st
                ON st."tenantId" = line."tenantId"
               AND st."idempotencyKey" LIKE 'spray:%'
               AND split_part(st."idempotencyKey", ':', 2) = line."id"
        )
        SELECT DISTINCT m."taskId"
          FROM moved m
         WHERE ((m."type" = 'CONSUMPTION' AND m."quantityDelta" < 0)
                OR (m."type" = 'HARVEST_IN' AND m."quantityDelta" > 0))
           AND NOT EXISTS (
               SELECT 1 FROM "StockTransaction" back
                WHERE back."tenantId" = m."tenantId"
                  AND back."idempotencyKey" IN (${USE_REVERSAL_PREFIX} || m."id", ${HARVEST_REVERSAL_PREFIX} || m."id"))
    `);
    return new Set(rows.map((r) => r.taskId));
}

// ═══════════════════════════════════════════════════════════════════
// 1. Purge Soft-Deleted Records (across all models)
// ═══════════════════════════════════════════════════════════════════

/**
 * Permanently removes soft-deleted records older than graceDays.
 *
 * Safety:
 *   - Only records with deletedAt < (now - graceDays) are purged
 *   - Hard-deletes via raw SQL to bypass soft-delete middleware
 *   - Emits DATA_PURGED audit event per record
 *   - Tenant-scoped
 *   - A task whose work holds a stock movement is never purged: it stays deleted for
 *     everybody and goes on telling a recall which field the lot went to
 *   - A public-page image is never purged here: `farm-media-retention` does it
 */
export async function purgeSoftDeletedOlderThan(
    options: PurgeSoftDeletedOptions = {},
): Promise<PurgeResult[]> {
    return runJob('purge-soft-deleted', async () => {
        const now = options.now ?? new Date();
        const graceDays = options.graceDays ?? DEFAULT_SOFT_DELETE_GRACE_DAYS;
        const dryRun = options.dryRun ?? false;
        const db = options.db ?? defaultPrisma;
        const cutoff = new Date(now.getTime() - graceDays * 86_400_000);

        const results: PurgeResult[] = [];

        for (const model of SOFT_DELETE_MODELS) {
            const key = model.charAt(0).toLowerCase() + model.slice(1);
            const delegate = (db as unknown as Record<string, ModelDelegate>)[key];
            if (!delegate) continue;

            // Find eligible records: soft-deleted before cutoff
            const whereClause: Record<string, unknown> = {
                deletedAt: { not: null, lt: cutoff },
            };
            if (options.tenantId) {
                whereClause.tenantId = options.tenantId;
            }
            // The row is all that says where the image's bytes are, and
            // `farm-media-retention` deletes it only once they are gone.
            if (model === 'FileRecord') whereClause.domain = { not: FARM_MEDIA_DOMAIN };

            const candidates = await delegate.findMany(withDeleted({
                where: whereClause,
                select: { id: true, tenantId: true },
            }));

            const scanned = candidates.length;
            let purged = 0;
            let stillReferenced = 0;

            if (!dryRun) {
                // Evidence carries BYTES — release the stored objects before
                // the rows go. Batched per tenant so the reference count is
                // one pair of queries per tenant rather than per record.
                if (model === 'Evidence') {
                    const byTenant = new Map<string, string[]>();
                    for (const record of candidates) {
                        const list = byTenant.get(record.tenantId);
                        if (list) list.push(record.id);
                        else byTenant.set(record.tenantId, [record.id]);
                    }
                    for (const [tenantId, ids] of byTenant) {
                        await purgeEvidenceBytes(db, tenantId, ids);
                    }
                }

                const keptForRecall =
                    model === 'Task' ? await tasksWithStockMovements(db, candidates.map((c) => c.id)) : new Set();

                for (const record of candidates) {
                    if (keptForRecall.has(record.id)) {
                        stillReferenced++;
                        continue;
                    }
                    try {
                        await purgeRow(db, model, record, {
                            reason: 'soft_delete_grace_expired',
                            graceDays,
                            purgedAt: now.toISOString(),
                        });
                        purged++;
                    } catch (err) {
                        // A machine a journal entry or a task names stays, still
                        // deleted for everybody, for as long as that record does.
                        // Thrown, it would stop the cleanup of every farm.
                        if (!isStillReferenced(err)) throw err;
                        stillReferenced++;
                    }
                }
            }

            results.push({ model, scanned, purged, stillReferenced, dryRun });

            if (scanned > 0) {
                logger.info('purge-soft-deleted', {
                    component: 'job',
                    model, scanned, purged, stillReferenced, dryRun, graceDays,
                });
            }
        }

        return results;
    }, { tenantId: options.tenantId });
}

// ═══════════════════════════════════════════════════════════════════
// 2. Purge Expired (Archived) Evidence
// ═══════════════════════════════════════════════════════════════════

/**
 * Permanently removes archived evidence that has been expired for longer
 * than the grace period. This is the final lifecycle step:
 *
 *   Evidence → expired → archived (by retention sweep) → purged (by this job)
 *
 * Safety:
 *   - Only evidence with isArchived=true AND expiredAt < (now - graceDays)
 *   - Must be soft-deleted OR archived (double-guard)
 *   - Emits DATA_PURGED audit event per record
 */
export async function purgeExpiredEvidenceOlderThan(
    options: PurgeExpiredEvidenceOptions = {},
): Promise<PurgeResult> {
    return runJob('purge-expired-evidence', async () => {
        const now = options.now ?? new Date();
        const graceDays = options.graceDays ?? DEFAULT_EVIDENCE_PURGE_DAYS;
        const dryRun = options.dryRun ?? false;
        const db = options.db ?? defaultPrisma;
        const cutoff = new Date(now.getTime() - graceDays * 86_400_000);

        const where: Prisma.EvidenceWhereInput = {
            isArchived: true,
            expiredAt: { not: null, lt: cutoff },
        };
        if (options.tenantId) {
            where.tenantId = options.tenantId;
        }

        const candidates = await db.evidence.findMany(withDeleted({
            where,
            select: { id: true, tenantId: true, title: true, fileRecordId: true },
        }));

        const scanned = candidates.length;
        let purged = 0;

        if (!dryRun) {
            // Release the BYTES before the rows. This purge used to delete the
            // Evidence row and leave the stored object on disk forever — while
            // emitting a DATA_PURGED audit entry saying the evidence was gone.
            // Grouped per tenant so the reference count is one query per
            // tenant, not one per row.
            const byTenant = new Map<string, string[]>();
            for (const ev of candidates) {
                const list = byTenant.get(ev.tenantId);
                if (list) list.push(ev.id);
                else byTenant.set(ev.tenantId, [ev.id]);
            }
            for (const [tenantId, ids] of byTenant) {
                await purgeEvidenceBytes(db, tenantId, ids);
            }

            for (const ev of candidates) {
                await purgeRow(db, 'Evidence', ev, {
                    title: ev.title,
                    reason: 'expired_evidence_grace_exceeded',
                    graceDays,
                    purgedAt: now.toISOString(),
                });

                purged++;
            }
        }

        logger.info('purge-expired-evidence', {
            component: 'job', scanned, purged, dryRun, graceDays,
        });

        return { model: 'Evidence', scanned, purged, dryRun };
    }, { tenantId: options.tenantId });
}

// ═══════════════════════════════════════════════════════════════════
// 3. Cross-Model Retention Sweep
// ═══════════════════════════════════════════════════════════════════

/**
 * Scans all models with retentionUntil and soft-deletes records
 * whose retention period has elapsed. Does NOT hard-delete.
 *
 * Lifecycle: active → retention expired → soft-deleted (by this job) → purged (by purge job)
 *
 * For Evidence specifically, this delegates to the existing
 * runEvidenceRetentionSweep which handles archival.
 */
export async function runRetentionSweep(
    options: PurgeOptions = {},
): Promise<RetentionSweepResult[]> {
    return runJob('retention-sweep-all', async () => {
        const now = options.now ?? new Date();
        const dryRun = options.dryRun ?? false;
        const db = options.db ?? defaultPrisma;
        const results: RetentionSweepResult[] = [];

        for (const model of RETENTION_MODELS) {
            // Evidence has its own specialized sweep (handles archival)
            if (model === 'Evidence') continue;

            const key = model.charAt(0).toLowerCase() + model.slice(1);
            const delegate = (db as unknown as Record<string, ModelDelegate>)[key];
            if (!delegate) continue;

            // Find records with retentionUntil < now AND not already soft-deleted
            const where: Record<string, unknown> = {
                retentionUntil: { not: null, lt: now },
                deletedAt: null,
            };
            if (options.tenantId) {
                where.tenantId = options.tenantId;
            }

            const candidates = await delegate.findMany({
                where,
                select: { id: true, tenantId: true },
            });

            const scanned = candidates.length;
            let expired = 0;

            if (!dryRun && scanned > 0) {
                for (const record of candidates) {
                    // Soft-delete the expired record
                    await delegate.update({
                        where: { id: record.id },
                        data: {
                            deletedAt: now,
                            deletedByUserId: null, // system action
                        },
                    });

                    // Emit audit event
                    await appendAuditEntry({
                        tenantId: record.tenantId,
                        userId: null,
                        actorType: 'SYSTEM',
                        action: 'DATA_EXPIRED',
                        entity: model,
                        entityId: record.id,
                        details: JSON.stringify({
                            reason: 'retention_period_elapsed',
                            expiredAt: now.toISOString(),
                        }),
                    });

                    expired++;
                }
            }

            results.push({ model, scanned, expired: dryRun ? scanned : expired });

            if (scanned > 0) {
                logger.info('retention-sweep', {
                    component: 'job', model, scanned, expired: dryRun ? scanned : expired, dryRun,
                });
            }
        }

        return results;
    }, { tenantId: options.tenantId });
}

// ═══════════════════════════════════════════════════════════════════
// 4. Integration Webhook Receipts
// ═══════════════════════════════════════════════════════════════════

/** Rows per statement, and statements per run: bounds the worst run after a backlog. */
const WEBHOOK_PURGE_CHUNK = 1_000;
const WEBHOOK_PURGE_MAX_CHUNKS = 50;

/**
 * Delete `IntegrationWebhookEvent` rows older than 30 days.
 *
 * Unlike its siblings this writes no audit entry per row: a receipt is
 * operational telemetry, not a farm record. A row may have no tenant (they
 * predate verification before persistence), so an unscoped run covers those too.
 */
export async function purgeIntegrationWebhookEvents(
    options: PurgeOptions = {},
): Promise<PurgeResult> {
    return runJob('purge-integration-webhook-events', async () => {
        const now = options.now ?? new Date();
        const dryRun = options.dryRun ?? false;
        const db = options.db ?? defaultPrisma;
        const cutoff = new Date(now.getTime() - WEBHOOK_EVENT_RETENTION_DAYS * 86_400_000);
        const where: Prisma.IntegrationWebhookEventWhereInput = {
            createdAt: { lt: cutoff },
            ...(options.tenantId ? { tenantId: options.tenantId } : {}),
        };

        const model = 'IntegrationWebhookEvent';
        if (dryRun) {
            return { model, scanned: await db.integrationWebhookEvent.count({ where }), purged: 0, dryRun };
        }

        const scope = options.tenantId
            ? Prisma.sql`AND "tenantId" = ${options.tenantId}`
            : Prisma.empty;
        let purged = 0;
        for (let i = 0; i < WEBHOOK_PURGE_MAX_CHUNKS; i++) {
            const n = await db.$executeRaw`
                DELETE FROM "IntegrationWebhookEvent"
                WHERE "id" IN (
                    SELECT "id" FROM "IntegrationWebhookEvent"
                    WHERE "createdAt" < ${cutoff} ${scope}
                    LIMIT ${WEBHOOK_PURGE_CHUNK}
                )
            `;
            purged += n;
            if (n < WEBHOOK_PURGE_CHUNK) break;
        }

        logger.info('purge-integration-webhook-events', { component: 'job', purged });
        return { model, scanned: purged, purged, dryRun };
    }, { tenantId: options.tenantId });
}
