/**
 * Deadline Monitor — Periodic Detection of Due/Overdue Items
 *
 * Scans for upcoming and overdue deadlines. Returns normalized
 * `DueItem[]` for downstream processing (notification dispatch,
 * dashboard aggregation, alerting).
 *
 * Monitored entities:
 *   - Task          → dueAt
 *
 * The Practice (nextDueAt) and Policy (nextReviewAt) scanners went
 * with their models in the GRC teardown; Task is the only monitored
 * entity type left here. Evidence expiry (retentionUntil / expiredAt)
 * is scanned by the separate evidence-expiry-monitor.
 *
 * Design principles:
 *   - Detection ONLY — no email sending, no side effects beyond audit logs
 *   - Tenant-isolated — all queries filter by tenantId
 *   - Idempotent — same input produces same output; safe to re-run
 *   - Deterministic — output is sorted and stable
 *   - Configurable windows — default [30, 7, 1] days
 *
 * @module app-layer/jobs/deadline-monitor
 */
import { prisma } from '@/lib/prisma';
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import type { DueItem, DueItemUrgency, JobRunResult } from './types';
import { scanPerFarm } from './per-farm-scan';
import { TERMINAL_WORK_ITEM_STATUSES } from '../domain/work-item-status';
import { EXCLUDE_DIARY_CONTAINERS } from '@/lib/operations/diary-container';

// ─── Configuration ──────────────────────────────────────────────────

export interface DeadlineMonitorOptions {
    tenantId?: string;
    /** Detection windows in days, sorted descending. Default: [30, 7, 1] */
    windows?: number[];
    /** Override current time (for testing) */
    now?: Date;
}

export interface DeadlineMonitorResult {
    items: DueItem[];
    counts: {
        overdue: number;
        urgent: number;
        upcoming: number;
    };
    byEntity: Record<string, number>;
}

// ─── Urgency Classifier ─────────────────────────────────────────────

/**
 * Classify a due date relative to now.
 * Returns null if the date is beyond the largest window.
 */
export function classifyUrgency(
    dueDate: Date,
    now: Date,
    windows: number[] = [30, 7, 1],
): { urgency: DueItemUrgency; daysRemaining: number } | null {
    const diffMs = dueDate.getTime() - now.getTime();
    const daysRemaining = Math.ceil(diffMs / 86_400_000);

    if (daysRemaining < 0) {
        return { urgency: 'OVERDUE', daysRemaining };
    }

    const maxWindow = Math.max(...windows);
    if (daysRemaining > maxWindow) {
        return null; // Not yet in any detection window
    }

    // Find the tightest matching window
    const urgentThreshold = windows.find(w => w <= 7) ?? 7;

    if (daysRemaining <= urgentThreshold) {
        return { urgency: 'URGENT', daysRemaining };
    }

    return { urgency: 'UPCOMING', daysRemaining };
}

// ─── Entity Scanners ────────────────────────────────────────────────

/**
 * Scan tasks with dueAt approaching or overdue.
 * Only open/in-progress tasks — not completed or cancelled.
 */
async function scanTasks(
    now: Date,
    maxWindow: number,
    tenantId?: string,
): Promise<DueItem[]> {
    const horizon = new Date(now.getTime() + maxWindow * 86_400_000);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: any = {
        deletedAt: null,
        status: { notIn: [...TERMINAL_WORK_ITEM_STATUSES] },
        dueAt: { not: null, lte: horizon },
        // Same as the due-date notifier next door: unreachable today because a
        // container has no `dueAt`, written down because the clause is what
        // keeps it unreachable.
        ...EXCLUDE_DIARY_CONTAINERS,
    };
    if (tenantId) where.tenantId = tenantId;

    const tasks = await scanPerFarm({
        job: 'deadline-monitor',
        tenantId,
        listFarms: async () => {
            const farms = await prisma.task.groupBy({ by: ['tenantId'], where });
            return farms;
        },
        readFarm: (farmId, take) =>
            prisma.task.findMany({
                where: { ...where, tenantId: farmId },
                select: {
                    id: true,
                    tenantId: true,
                    title: true,
                    dueAt: true,
                    assigneeUserId: true,
                },
                orderBy: { dueAt: 'asc' },
                take,
            }),
    });

    const items: DueItem[] = [];
    for (const t of tasks) {
        if (!t.dueAt) continue;
        const classification = classifyUrgency(t.dueAt, now);
        if (!classification) continue;

        items.push({
            entityType: 'TASK',
            entityId: t.id,
            tenantId: t.tenantId,
            name: t.title,
            // A descriptor, not a sentence — the digest renders it in the
            // RECIPIENT's language, and one item can reach several
            // recipients whose languages differ (#694).
            reason: classification.urgency === 'OVERDUE'
                ? { key: 'taskOverdue', params: { days: Math.abs(classification.daysRemaining) } }
                : { key: 'taskDue', params: { days: classification.daysRemaining } },
            urgency: classification.urgency,
            dueDate: t.dueAt.toISOString(),
            daysRemaining: classification.daysRemaining,
            ownerUserId: t.assigneeUserId ?? undefined,
        });
    }
    return items;
}

// ─── Main Entry Point ───────────────────────────────────────────────

/**
 * Run the deadline monitor — scans every monitored entity type and
 * returns a normalized list of due/overdue items.
 *
 * This is a detection-only job. It does NOT:
 *   - Send emails
 *   - Create tasks
 *   - Modify any database records
 *
 * The output is suitable for downstream notification dispatch.
 */
export async function runDeadlineMonitor(
    options: DeadlineMonitorOptions = {},
): Promise<{ result: JobRunResult; items: DueItem[] }> {
    const jobRunId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const startMs = performance.now();

    return runJob('deadline-monitor', async () => {
        const now = options.now ?? new Date();
        const windows = options.windows ?? [30, 7, 1];
        const maxWindow = Math.max(...windows);

        // Task is the only monitored entity type left — the Practice
        // and Policy scanners went with their models. The scanner stays
        // factored out so a second one can rejoin this list.
        const items = await scanTasks(now, maxWindow, options.tenantId);

        // Sort by urgency (OVERDUE first, then by days remaining)
        items.sort((a, b) => {
            const urgencyOrder = { OVERDUE: 0, URGENT: 1, UPCOMING: 2 };
            const ua = urgencyOrder[a.urgency];
            const ub = urgencyOrder[b.urgency];
            if (ua !== ub) return ua - ub;
            return a.daysRemaining - b.daysRemaining;
        });

        const counts = {
            overdue: items.filter(i => i.urgency === 'OVERDUE').length,
            urgent: items.filter(i => i.urgency === 'URGENT').length,
            upcoming: items.filter(i => i.urgency === 'UPCOMING').length,
        };

        const byEntity: Record<string, number> = {};
        for (const item of items) {
            byEntity[item.entityType] = (byEntity[item.entityType] ?? 0) + 1;
        }

        logger.info('deadline monitor completed', {
            component: 'job',
            jobName: 'deadline-monitor',
            total: items.length,
            ...counts,
            byEntity,
        });

        const durationMs = Math.round(performance.now() - startMs);

        const result: JobRunResult = {
            jobName: 'deadline-monitor',
            jobRunId,
            success: true,
            startedAt,
            completedAt: new Date().toISOString(),
            durationMs,
            itemsScanned: items.length,
            itemsActioned: counts.overdue + counts.urgent,
            itemsSkipped: counts.upcoming,
            details: { counts, byEntity },
        };

        return { result, items };
    }, { tenantId: options.tenantId });
}
