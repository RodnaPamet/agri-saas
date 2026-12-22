import type { WorkItemStatus } from '@prisma/client';
import { RequestContext } from '../types';
import { badRequest, codedBadRequest } from '@/lib/errors/types';
import { runInTenantContext } from '@/lib/db-context';
import { withDeleted } from '@/lib/soft-delete';
import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { JournalRepository } from '../repositories/JournalRepository';
import { WorkItemRepository } from '../repositories/WorkItemRepository';
import { createTask, addTaskLink, listTasks, attachParcelIds } from './task';
import { getFarmTaskType } from '@/lib/agriculture/farm-task-types';
import { isUniqueViolation } from '@/lib/errors/prisma';

/**
 * Farm tasks — assignable field work tied to places/crops/equipment.
 *
 * This is a THIN orchestration over the IC Task module (reused unchanged):
 * a FARM_TASK is a `Task` whose LiteFarm-catalog type + category ride in
 * `metadataJson`, linked to Location/Parcel/Equipment via `TaskLink`, and
 * assigned through the same path that fires the TASK_ASSIGNED notification.
 * No change to `usecases/task.ts`, `TaskLink`, or the assignment pipeline.
 */

/** The two WorkItemTypes that make up an operator's farm queue. */
const FARM_TASK_TYPES_FILTER = ['FARM_TASK', 'FIELD_OPERATION'] as const;

export interface CreateFarmTaskInput {
    title: string;
    /** A key from the farm-task-type catalog (src/lib/agriculture). */
    farmTaskType: string;
    description?: string | null;
    priority?: string;
    dueAt?: string | null;
    assigneeUserId?: string | null;
    locationIds?: string[];
    parcelIds?: string[];
    equipmentIds?: string[];
}

function assertAllOwned(label: string, requested: string[], valid: Set<string>) {
    const missing = requested.filter((id) => !valid.has(id));
    if (missing.length) {
        // #1918 — the message used to read "... not found or belongs to a
        // different tenant: <cuid>". Both halves were wrong to display: the
        // predicate confirms the id EXISTS somewhere, which is the one answer
        // a tenant boundary must not give, and the cuid is noise to a farmer.
        // The id moves to `params`, where a client can use it and no one
        // reads it off a screen.
        throw codedBadRequest('INVALID_LINK', `${label} not found.`, { id: missing[0] });
    }
}

/**
 * Create a farm task. Link ownership is validated BEFORE the task is
 * created so a bad link never leaves an orphan task. Then the IC Task
 * module does the work: createTask (with the FARM_TASK discriminator +
 * catalog type in metadata + assignee → TASK_ASSIGNED) and addTaskLink
 * per place/equipment.
 */
/**
 * The task a replayed request already minted — same outbox id, same
 * `Idempotency-Key`, same `clientMutationId`. Returns the original so a
 * re-send never doubles the work.
 *
 * Scoped to `type: 'FARM_TASK'` deliberately. `clientMutationId` is unique per
 * TENANT, not per type, so an unscoped read could return a FIELD_OPERATION
 * task minted from the same outbox id and hand the caller the wrong row.
 *
 * `withDeleted`, because a deleted task still holds the key: a re-send that did
 * not find it would fail on the unique index for ever. A retry must not undo a
 * deletion either, so it is answered with the task it once created.
 */
async function findFarmTaskByMutationKey(ctx: RequestContext, idempotencyKey: string) {
    return runInTenantContext(ctx, (db) =>
        db.task.findFirst(withDeleted({
            where: { tenantId: ctx.tenantId, clientMutationId: idempotencyKey, type: 'FARM_TASK' as const },
        })),
    );
}

export async function createFarmTask(
    ctx: RequestContext,
    input: CreateFarmTaskInput,
    idempotencyKey?: string | null,
) {
    // Offline exactly-once. A task queued in a field and replayed over a flaky
    // link carries the same outbox id as `Idempotency-Key`. If that key already
    // minted a task, return the original and do NO further work — createTask
    // below also writes an audit event, emits a TASK_CREATED automation event
    // and enqueues an assignee notification, so a second pass would duplicate
    // all three even if the row itself were deduped.
    if (idempotencyKey) {
        const existing = await findFarmTaskByMutationKey(ctx, idempotencyKey);
        if (existing) return existing;
    }

    // AFTER the replay check, and that order is deliberate: a task created
    // before the grace expired and replayed afterwards must return the
    // ORIGINAL, not 403. Gating first would tell a client its write failed
    // when the task is already in the list — the same ordering argument the
    // exchange block check makes.
    await assertNotPastDueRestricted(ctx, 'task.create');

    const typeDef = getFarmTaskType(input.farmTaskType);
    if (!typeDef) {
        // #1918 — `{ type }` added so the catalogue entry can NAME the type.
        // Interpolating it into the English only would force a Bulgarian entry
        // to drop it, trading the useful half of the sentence for the readable
        // half.
        throw codedBadRequest(
            'INVALID_FARM_TASK_TYPE',
            `Unknown farm task type: ${input.farmTaskType}`,
            { type: String(input.farmTaskType) },
        );
    }

    const locationIds = input.locationIds ?? [];
    const parcelIds = input.parcelIds ?? [];
    const equipmentIds = input.equipmentIds ?? [];

    // Validate every link target belongs to the tenant (no orphan on failure).
    await runInTenantContext(ctx, async (db) => {
        if (locationIds.length) {
            assertAllOwned('Location', locationIds, await JournalRepository.validLocationIds(db, ctx, locationIds));
        }
        if (parcelIds.length) {
            assertAllOwned('Parcel', parcelIds, await JournalRepository.validParcelIds(db, ctx, parcelIds));
        }
        if (equipmentIds.length) {
            assertAllOwned('Equipment', equipmentIds, await JournalRepository.validEquipmentIds(db, ctx, equipmentIds));
        }
    });

    let task;
    try {
        task = await createTask(ctx, {
            type: 'FARM_TASK',
            title: input.title,
            description: input.description ?? null,
            priority: input.priority,
            dueAt: input.dueAt ?? null,
            assigneeUserId: input.assigneeUserId ?? null,
            metadataJson: { farmTaskType: typeDef.key, farmTaskCategory: typeDef.category },
            clientMutationId: idempotencyKey ?? null,
        });
    } catch (err) {
        // Race backstop — two replays of the same queued task reach the unique
        // (tenantId, clientMutationId) index together. The loser gets a P2002
        // from the INSERT, before any event is logged, so re-reading the
        // winner's row is both safe and correct.
        if (idempotencyKey && isUniqueViolation(err)) {
            const existing = await findFarmTaskByMutationKey(ctx, idempotencyKey);
            if (existing) return existing;
        }
        throw err;
    }

    // Reuse TaskLink via the Task module's addTaskLink (entityType is the
    // freshly-widened enum value).
    for (const id of locationIds) await addTaskLink(ctx, task.id, 'LOCATION', id);
    for (const id of parcelIds) await addTaskLink(ctx, task.id, 'PARCEL', id);
    for (const id of equipmentIds) await addTaskLink(ctx, task.id, 'EQUIPMENT', id);

    return task;
}

export interface FarmTaskQueueOptions {
    /** Defaults to the caller (the operator's own queue) when scope is 'mine'.
     *  An ARRAY since the assignee facet is multi-select on /farm-tasks. */
    assigneeUserId?: string[];
    status?: WorkItemStatus[];
    /**
     * When true, return only the operator's OUTSTANDING work — tasks that
     * still need them. Excludes terminal statuses (RESOLVED/CLOSED/CANCELED)
     * AND PENDING_REVIEW (a field operation whose parcels are all marked is
     * the reviewer's turn, not the operator's). Drives the "My work" screen.
     */
    openOnly?: boolean;
    /**
     * 'mine' (default) → tasks assigned to the caller (the operator queue that
     * backs /my-work and the bare endpoint).
     * 'all' → every FARM_TASK + FIELD_OPERATION in the tenant. This backs the
     * /farm-tasks page now that it is the SOLE task UI: OWNER/ADMIN/EDITOR must
     * see and manage tasks they assigned to others, and the assignee filter is
     * only meaningful across assignees. Still gated by task READ permission
     * inside `listTasks` (same visibility the retired compliance list had).
     */
    scope?: 'mine' | 'all';
}

/**
 * Statuses that count as an operator's outstanding to-do.
 *
 * EXPORTED because #2948's `GET /farm-tasks/{taskId}/machine` authorises on
 * "you are the assignee of an OPEN task", and a second spelling of which
 * statuses are open would let the two surfaces disagree about whether a
 * driver may still see their machine.
 */
export const OPERATOR_OPEN_STATUSES = new Set(['OPEN', 'TRIAGED', 'IN_PROGRESS', 'BLOCKED']);

/**
 * An operator's farm-work queue — FARM_TASK + FIELD_OPERATION assigned to
 * the user, soonest-due first. Reuses `listTasks` (one bounded call per
 * type) and merges; no new repository surface.
 */
export async function listMyFarmTasks(ctx: RequestContext, opts: FarmTaskQueueOptions = {}) {
    const scope = opts.scope ?? 'mine';
    // 'all' leaves assignee unset (unless an explicit narrowing was asked for)
    // so `listTasks` returns every tenant task of the type; 'mine' defaults to
    // the caller. `listTasks` still asserts read permission either way.
    // 'all' honours whatever the facet selected (possibly nothing);
    // 'mine' falls back to the caller when the facet is empty.
    const assigneeUserId =
        scope === 'all'
            ? opts.assigneeUserId
            : (opts.assigneeUserId?.length
                ? opts.assigneeUserId
                : ctx.userId
                  ? [ctx.userId]
                  : undefined);

    const lists = await Promise.all(
        FARM_TASK_TYPES_FILTER.map((type) =>
            listTasks(
                ctx,
                {
                    assigneeUserId,
                    status: opts.status,
                    type,
                },
                { take: 200 },
            ),
        ),
    );
    let merged = lists.flat();

    // Operator "outstanding work" filter — drops done + awaiting-review rows.
    if (opts.openOnly) {
        merged = merged.filter((t) => OPERATOR_OPEN_STATUSES.has(t.status));
    }

    // Soonest-due first; null dueAt sinks to the bottom; newest as tiebreak.
    merged.sort((a, b) => {
        const da = a.dueAt ? new Date(a.dueAt).getTime() : Infinity;
        const db = b.dueAt ? new Date(b.dueAt).getTime() : Infinity;
        if (da !== db) return da - db;
        return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
    // The parcel ids the map badges count, attached once for the whole capped
    // queue rather than fetched per row by the client (#2474). After the slice,
    // so the two reads cover only what is returned.
    return attachParcelIds(ctx, merged.slice(0, 200));
}

// ─── Dashboard trend ───

export interface FarmTaskTrendPoint {
    /** UTC calendar day, ISO `YYYY-MM-DD`. */
    date: string;
    /** Farm tasks created on this day. */
    created: number;
    /** Farm tasks completed (RESOLVED / CLOSED) on this day. */
    completed: number;
}

const TREND_DEFAULT_DAYS = 14;
const TREND_MIN_DAYS = 7;
const TREND_MAX_DAYS = 60;
const DAY_MS = 86_400_000;

/** UTC-midnight epoch ms of the calendar day containing `d`. */
function utcDayStartMs(d: Date): number {
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** ISO `YYYY-MM-DD` for a UTC-midnight epoch ms. */
function isoDay(ms: number): string {
    return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Daily "created vs completed" farm-task counts over the last N days
 * (default 14), for the dashboard trendline. Buckets by UTC calendar day and
 * pre-seeds every day at zero so gaps render flat, not missing. A task
 * created before the window but completed within it counts only in the
 * completed series (and vice-versa); a task both created and completed
 * in-window counts once in each series, on its respective day.
 */
export async function getFarmTaskTrend(
    ctx: RequestContext,
    days: number = TREND_DEFAULT_DAYS,
): Promise<FarmTaskTrendPoint[]> {
    const span = Math.min(
        TREND_MAX_DAYS,
        Math.max(TREND_MIN_DAYS, Math.floor(days) || TREND_DEFAULT_DAYS),
    );
    const todayStart = utcDayStartMs(new Date());
    const firstDay = todayStart - (span - 1) * DAY_MS;

    const created = new Map<string, number>();
    const completed = new Map<string, number>();
    const order: string[] = [];
    for (let i = 0; i < span; i++) {
        const key = isoDay(firstDay + i * DAY_MS);
        order.push(key);
        created.set(key, 0);
        completed.set(key, 0);
    }

    const rows = await runInTenantContext(ctx, (db) =>
        WorkItemRepository.farmTaskTrendRows(db, ctx, new Date(firstDay)),
    );

    for (const row of rows) {
        const cKey = isoDay(utcDayStartMs(row.createdAt));
        if (created.has(cKey)) created.set(cKey, (created.get(cKey) ?? 0) + 1);
        if (row.completedAt) {
            const dKey = isoDay(utcDayStartMs(row.completedAt));
            if (completed.has(dKey)) completed.set(dKey, (completed.get(dKey) ?? 0) + 1);
        }
    }

    return order.map((date) => ({
        date,
        created: created.get(date) ?? 0,
        completed: completed.get(date) ?? 0,
    }));
}
