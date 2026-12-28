/**
 * Evidence retention usecases:
 * - updateEvidenceRetention
 * - listExpiringEvidence
 * - listExpiredEvidence
 * - archiveEvidence
 * - unarchiveEvidence
 */
import { Prisma, RetentionPolicy } from '@prisma/client';
import { RequestContext } from '../types';
import { assertCanRead, assertCanWrite, assertCanAdmin, assertNotWithheld } from '../policies/common';
import { logEvent } from '../events/audit';
import { evidenceRef } from '@/lib/audit/subject-refs';
import { runInTenantContext } from '@/lib/db-context';
import { codedForbidden, codedNotFound } from '@/lib/errors/types';
import { runEvidenceRetentionSweep } from '../jobs/retention';

/** Ceiling on the two lists below; each is ordered so the rows that matter come first. */
const RETENTION_LIST_LIMIT = 500;

/**
 * Update retention settings on an evidence record.
 *
 * ADMIN/EDITOR, except that only an ADMIN may bring the end CLOSER: a date
 * already past, or one earlier than the record has. The sweep archives on that
 * date, and deleting evidence outright is an admin act. Setting a first future
 * date, extending one and clearing it stay open to a writer.
 */
export async function updateEvidenceRetention(
    ctx: RequestContext,
    evidenceId: string,
    data: {
        retentionUntil?: string | null;
        retentionPolicy?: string;
        retentionDays?: number | null;
    },
) {
    assertCanWrite(ctx);
    assertNotWithheld(ctx, 'evidence.edit');

    return runInTenantContext(ctx, async (db) => {
        const evidence = await db.evidence.findFirst({
            where: { id: evidenceId, tenantId: ctx.tenantId },
        });
        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');

        const updateData: Prisma.EvidenceUpdateInput = {};
        if (data.retentionUntil !== undefined) {
            updateData.retentionUntil = data.retentionUntil ? new Date(data.retentionUntil) : null;
        }
        if (data.retentionPolicy !== undefined) {
            updateData.retentionPolicy = data.retentionPolicy as RetentionPolicy;
        }
        if (data.retentionDays !== undefined) {
            updateData.retentionDays = data.retentionDays;
        }

        // If retentionPolicy is DAYS_AFTER_UPLOAD and retentionDays set, compute retentionUntil
        if (
            (data.retentionPolicy === 'DAYS_AFTER_UPLOAD' || evidence.retentionPolicy === 'DAYS_AFTER_UPLOAD') &&
            (data.retentionDays ?? evidence.retentionDays)
        ) {
            const days = data.retentionDays ?? evidence.retentionDays ?? 0;
            const base = evidence.createdAt;
            updateData.retentionUntil = new Date(base.getTime() + days * 86_400_000);
        }

        const next = updateData.retentionUntil;
        const currentEnd = evidence.retentionUntil?.getTime();
        if (next instanceof Date && !ctx.permissions.canAdmin && next.getTime() !== currentEnd) {
            if (next.getTime() < Date.now() || (currentEnd !== undefined && next.getTime() < currentEnd)) {
                throw codedForbidden(
                    'EVIDENCE_RETENTION_SHORTEN_NOT_PERMITTED',
                    'Only a farm administrator can shorten how long evidence is kept.',
                );
            }
        }

        const updated = await db.evidence.update({
            where: { id: evidenceId },
            data: updateData,
        });

        await logEvent(db, ctx, {
            action: 'EVIDENCE_RETENTION_UPDATED',
            entityType: 'Evidence',
            entityId: evidenceId,
            details: JSON.stringify({
                retentionUntil: updateData.retentionUntil,
                retentionPolicy: updateData.retentionPolicy,
                retentionDays: updateData.retentionDays,
            }),
            detailsJson: {
                category: 'data_lifecycle',
                operation: 'retention_updated',
                model: 'Evidence',
                retentionUntil: updateData.retentionUntil ? String(updateData.retentionUntil) : null,
                retentionPolicy: updateData.retentionPolicy,
                retentionDays: updateData.retentionDays,
            },
        });

        return updated;
    });
}

/**
 * List evidence expiring within N days.
 */
export async function listExpiringEvidence(ctx: RequestContext, days: number = 30) {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'evidence.view');
    const future = new Date(Date.now() + days * 86_400_000);

    return runInTenantContext(ctx, (db) =>
        db.evidence.findMany({
            where: {
                tenantId: ctx.tenantId,
                retentionUntil: { not: null, lte: future },
                isArchived: false,
                deletedAt: null,
            },
            orderBy: { retentionUntil: 'asc' },
            take: RETENTION_LIST_LIMIT,
        }),
    );
}

/**
 * List already-expired evidence (isArchived=true by retention sweep).
 */
export async function listExpiredEvidence(ctx: RequestContext) {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'evidence.view');

    return runInTenantContext(ctx, (db) =>
        db.evidence.findMany({
            where: {
                tenantId: ctx.tenantId,
                expiredAt: { not: null },
                deletedAt: null,
            },
            orderBy: { expiredAt: 'desc' },
            take: RETENTION_LIST_LIMIT,
        }),
    );
}

/**
 * Archive evidence manually. ADMIN/EDITOR only.
 */
export async function archiveEvidence(ctx: RequestContext, evidenceId: string) {
    assertCanWrite(ctx);
    assertNotWithheld(ctx, 'evidence.edit');

    return runInTenantContext(ctx, async (db) => {
        const evidence = await db.evidence.findFirst({
            where: { id: evidenceId, tenantId: ctx.tenantId },
        });
        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');
        if (evidence.isArchived) return evidence; // idempotent

        const updated = await db.evidence.update({
            where: { id: evidenceId },
            data: { isArchived: true },
        });

        await logEvent(db, ctx, {
            action: 'EVIDENCE_ARCHIVED',
            entityType: 'Evidence',
            entityId: evidenceId,
            details: JSON.stringify({ title: evidenceRef(evidenceId), reason: 'manual' }),
            detailsJson: {
                category: 'data_lifecycle',
                operation: 'archived',
                model: 'Evidence',
                reason: 'manual',
            },
        });

        return updated;
    });
}

/**
 * Unarchive evidence. ADMIN/EDITOR only.
 */
export async function unarchiveEvidence(ctx: RequestContext, evidenceId: string) {
    assertCanWrite(ctx);
    assertNotWithheld(ctx, 'evidence.edit');

    return runInTenantContext(ctx, async (db) => {
        const evidence = await db.evidence.findFirst({
            where: { id: evidenceId, tenantId: ctx.tenantId },
        });
        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');
        if (!evidence.isArchived) return evidence; // idempotent

        const updated = await db.evidence.update({
            where: { id: evidenceId },
            data: { isArchived: false },
        });

        await logEvent(db, ctx, {
            action: 'EVIDENCE_UNARCHIVED',
            entityType: 'Evidence',
            entityId: evidenceId,
            details: JSON.stringify({ title: evidenceRef(evidenceId) }),
            detailsJson: {
                category: 'data_lifecycle',
                operation: 'unarchived',
                model: 'Evidence',
            },
        });

        return updated;
    });
}

/**
 * Run retention sweep (ADMIN only or system job).
 */
export async function runRetentionSweepUsecase(
    ctx: RequestContext,
    options: { dryRun?: boolean } = {},
) {
    assertCanAdmin(ctx);
    return runEvidenceRetentionSweep({
        tenantId: ctx.tenantId,
        dryRun: options.dryRun,
    });
}

/**
 * Get retention metrics for the tenant.
 */
export async function getRetentionMetrics(ctx: RequestContext) {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'evidence.view');
    const now = new Date();
    const in30Days = new Date(Date.now() + 30 * 86_400_000);

    return runInTenantContext(ctx, async (db) => {
        const expiringCount = await db.evidence.count({
            where: {
                tenantId: ctx.tenantId,
                retentionUntil: { not: null, lte: in30Days, gt: now },
                isArchived: false,
                deletedAt: null,
            },
        });

        const archivedCount = await db.evidence.count({
            where: {
                tenantId: ctx.tenantId,
                isArchived: true,
                deletedAt: null,
            },
        });

        // `isArchived: false` was HERE until #3281, and it made this count
        // mean something its name does not.
        //
        // `runEvidenceRetentionSweep` writes `expiredAt` and `isArchived` in
        // the SAME update, so every record the sweep processed was excluded
        // from this count at the moment it joined `listExpiredEvidence`. In a
        // farm whose sweep is up to date the count was therefore ZERO while
        // that list was long — a dashboard reading "Expired: 0" beside a list
        // of everything, which looks like a broken counter.
        //
        // It was measuring the sweep BACKLOG. Owner ruling 2026-11-27: the
        // card means "records whose retention has lapsed", so the clause is
        // gone and this now agrees with the list it sits beside. The number
        // only grows, which is what "expired" implies.
        //
        // `archivedCount` above is NOT the complement of this and never was —
        // it counts archived records with no condition on expiry, so it
        // includes manual archives. The three counts range over three
        // populations and that is deliberate; see `evidence-retention.paths.ts`.
        const expiredCount = await db.evidence.count({
            where: {
                tenantId: ctx.tenantId,
                expiredAt: { not: null },
                deletedAt: null,
            },
        });

        // GRC teardown phase 3 — the `topPracticesWithExpiringEvidence`
        // breakdown that used to accompany these counts grouped by
        // Evidence.practiceId; both the column and Practice are gone, and
        // no surviving Evidence relation carries an equivalent grouping.
        return {
            expiringCount,
            archivedCount,
            expiredCount,
        };
    });
}

/**
 * Assert that evidence is not archived. Use before linking evidence.
 * Throws badRequest if archived.
 */
export async function assertNotArchived(ctx: RequestContext, evidenceId: string) {
    return runInTenantContext(ctx, async (db) => {
        const evidence = await db.evidence.findFirst({
            where: { id: evidenceId, tenantId: ctx.tenantId },
        });
        if (!evidence) throw codedNotFound('EVIDENCE_NOT_FOUND', 'That evidence was not found.');
        if (evidence.isArchived) {
            const { badRequest } = await import('@/lib/errors/types');
            throw badRequest('Cannot link archived evidence. Unarchive first or use active evidence.');
        }
        return evidence;
    });
}
