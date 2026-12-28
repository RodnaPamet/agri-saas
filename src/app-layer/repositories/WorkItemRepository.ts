import { dueWindow, type TaskDue } from '@/lib/tasks/due-window';
import { PrismaTx } from '@/lib/db-context';
import { RequestContext } from '../types';
import { Prisma, WorkItemStatus, WorkItemType, WorkItemSeverity, WorkItemPriority, WorkItemSource, TaskLinkEntityType, TaskLinkRelation } from '@prisma/client';
import { EXCLUDE_DIARY_CONTAINERS } from '@/lib/operations/diary-container';
import { buildCursorWhere, CURSOR_ORDER_BY, computePageInfo, clampLimit } from '@/lib/pagination';
import type { PaginatedResponse } from '@/lib/dto/pagination';
import {
    TERMINAL_WORK_ITEM_STATUSES,
    COMPLETED_WORK_ITEM_STATUSES,
    isTerminalStatus,
    isCompletedStatus,
} from '../domain/work-item-status';

// ─── Filters ───

export interface TaskFilters {
    status?: WorkItemStatus[];
    type?: string;
    severity?: string;
    priority?: string;
    assigneeUserId?: string[];
    due?: TaskDue;
    q?: string;
    linkedEntityType?: string;
    linkedEntityId?: string;
    /**
     * Only this person's tasks, whatever else is asked for. ANDed with
     * `assigneeUserId` rather than replacing it, so asking for a colleague's
     * finds nothing instead of quietly answering with one's own.
     */
    onlyAssignedTo?: string;
}

export interface TaskListParams {
    limit?: number;
    cursor?: string;
    filters?: TaskFilters;
}

// PR-9 — tight SELECT shape for the Tasks list page. Mirrors the
// per-entity trims that PR-3 landed on the other seven list-page
// repos. The previous `include: { assignee, createdBy, _count }`
// returned all Task scalars (incl. encrypted-at-rest `description`
// and `metadataJson`) plus three `_count` correlated subqueries the
// list view never reads (the TasksClient never references
// `_count.{links,comments,watchers}`). Detail (getById) keeps the
// wider shape on purpose.
/**
 * Exported for `tests/guards/task-list-spec-matches-projection.test.ts`, which
 * compares it against the published `FarmTaskListItem` schema. A field the spec
 * declares and this does not project is a promise to clients the server does
 * not keep, and `.passthrough()` means nothing else notices.
 */
export const taskListSelect = {
    /**
     * These two are projected for the COMPUTED `mayDelete` on the row (#2395)
     * and are stripped before the response — `TaskListItem` is documented as a
     * twelve-field projection plus that flag, and leaking an author id into a
     * list would widen what the row says about who did what.
     *
     * They are also what makes the flag cacheable: both are facts about the
     * ROW, not about the caller, so the shared list cache can hold them and the
     * per-caller decision is made after the cache read. Putting `mayDelete`
     * itself in the cached payload would serve one farmer's permissions to
     * another for the TTL — the key is
     * `prefix:entity:operation:tenantId:vN:filterHash` and carries no user.
     */
    createdByUserId: true,
    treatmentGroupId: true,
    id: true,
    key: true,
    title: true,
    type: true,
    severity: true,
    // `priority` is projected because the list is ORDERED by it
    // (`[{ priority: 'asc' }, { createdAt: 'desc' }]`), is filterable
    // (`where.priority`) and is indexed for exactly that
    // (`@@index([tenantId, priority, createdAt])`). Omitting it meant the
    // server sorted every list by a field no caller could see, so a client
    // could neither show the reason for the order nor re-sort on it — the
    // native client found this by having one urgency signal (severity) where
    // the product has two.
    priority: true,
    status: true,
    dueAt: true,
    createdAt: true,
    updatedAt: true,
    /**
     * When the work was COMPLETED, for a row that wants to say «Завършена на …».
     *
     * The column has existed and been written since the model did — `setStatus`
     * and `bulkSetStatus` both stamp `isCompletedStatus(status) ? new Date() : null`
     * — and the dashboard's completed-vs-created trend already reads it, with a
     * docblock asserting that a non-null value is exactly "completed work". It
     * was simply never projected here, so the only client able to show a
     * completion date was the one that could run that aggregate.
     *
     * Requested by agrent-ios: the phone shipped «Отворена на …» (opened on)
     * where the owner wanted «Завършена на …», because a list row had no other
     * honest option. `updatedAt` is NOT a substitute and they were right to
     * refuse it — any later edit to a closed task moves it, so a task completed
     * in March and re-assigned in September would report September.
     *
     * Costs no migration and no backfill: every task ever completed already
     * carries its date, so this is correct retroactively the moment it deploys.
     */
    completedAt: true,
    assigneeUserId: true,
    /**
     * `email` is projected here DELIBERATELY, and the decision is the owner's
     * (2026-09-22). Do not remove it as PII over-projection — two sibling
     * projections were trimmed for exactly that reason in #1062 and this one
     * was examined and KEPT, so the trail points the wrong way without this.
     *
     * It is read, in two places that both degrade badly without it:
     *   - the web list's search haystack matches on it, so an admin can find a
     *     colleague by address when two people share a name; and
     *   - it is the display fallback when `name` is null, on the web
     *     (`row.assignee?.name ?? row.assignee?.email`) and in the native
     *     client's `Assignee.displayName`.
     *
     * The cost is real and was weighed rather than overlooked: `/farm-tasks`
     * is on `PERSISTABLE_PATHS`, so this address is written to plaintext
     * storage on the operator's device, and the native client's response cache
     * stores raw bytes. The rule that came out of it is worth keeping: a
     * payload carries personal data when something RENDERS it, and not
     * otherwise. `owner.email` on locations and `watchers[].user.email` on the
     * task detail both failed that test; this one passed it.
     */
    assignee: { select: { id: true, name: true, email: true } },
} as const;

// ─── Task Repository ───

export class WorkItemRepository {
    static async list(
        db: PrismaTx,
        ctx: RequestContext,
        filters: TaskFilters = {},
        options: { take?: number } = {},
    ) {
        const where = WorkItemRepository._buildWhere(ctx, filters);
        return db.task.findMany({
            where,
            // Newest first, no urgency sort — owner, 2026-10-09, alongside
            // removing «Приоритет» from the web task UI. Ordering by a field no
            // caller can see is the defect `taskListSelect`'s comment below
            // records being fixed once already; hiding the field re-created it,
            // so the sort goes rather than the projection.
            //
            // `CURSOR_ORDER_BY` rather than a local literal, because the
            // cursor-paginated read at `listTasksPage` ALREADY used it — so
            // this list was ordered by priority while the paged list was
            // ordered newest-first, and the same tenant's tasks came back in
            // two different orders depending on whether a cursor was passed.
            // Sharing the constant is what stops them drifting apart again.
            //
            // It also brings the `{ id: 'desc' }` tiebreaker, which this path
            // lacked: `createdAt` ties are real for bulk-created tasks, and
            // without it their relative order was arbitrary between reads.
            orderBy: CURSOR_ORDER_BY,
            select: taskListSelect,
            ...(options.take ? { take: options.take } : {}),
        });
    }

    /**
     * Raw timestamp rows backing the dashboard "tasks — created vs
     * completed" trend. Returns just `{ createdAt, completedAt }` for every
     * farm task (FARM_TASK + FIELD_OPERATION) CREATED or COMPLETED since
     * `since`; the usecase buckets them into daily counts. Tenant-scoped
     * (RLS + explicit `tenantId`). `completedAt` is only set on RESOLVED /
     * CLOSED (never CANCELED — see `COMPLETED_WORK_ITEM_STATUSES` and the
     * `setStatus` write below, which is what makes this true), so a
     * non-null `completedAt` is exactly "completed work" and this query
     * needs no status predicate of its own. Bounded by a hard `take` — a
     * single farm's N-day task volume sits far below it; the cap only
     * guards the dashboard read against a pathological tenant.
     */
    static async farmTaskTrendRows(db: PrismaTx, ctx: RequestContext, since: Date) {
        return db.task.findMany({
            where: {
                tenantId: ctx.tenantId,
                type: { in: [WorkItemType.FARM_TASK, WorkItemType.FIELD_OPERATION] },
                OR: [{ createdAt: { gte: since } }, { completedAt: { gte: since } }],
                // A raw `findMany`, so it does not inherit `_buildWhere`'s
                // exclusion and needs its own. Without it the dashboard counts
                // a diary record as N tasks created — and, because a container
                // is born resolved, as N completed on the same day: a trend
                // line that moves when somebody writes up last week's work.
                ...EXCLUDE_DIARY_CONTAINERS,
            },
            select: { createdAt: true, completedAt: true },
            take: 5000,
        });
    }

    /**
     * B7 (2026-06-07) — generic batched linked-task counter for entities
     * that link tasks ONLY via TaskLink (no direct FK) — Asset, Risk, … .
     * Returns an `entityId → { total, done }` map. ONE indexed query over
     * [tenantId, entityType, entityId]; NOT an N+1 over the entity list.
     * `done` = RESOLVED|CLOSED.
     */
    static async countLinkedToEntities(
        db: PrismaTx,
        ctx: RequestContext,
        entityType: TaskLinkEntityType,
        entityIds: string[],
    ): Promise<Map<string, { total: number; done: number }>> {
        const result = new Map<string, { total: number; done: number }>();
        if (entityIds.length === 0) return result;

        // entityId → (taskId → status), dedup by task id.
        const perEntity = new Map<string, Map<string, string>>();
        const links = await db.taskLink.findMany({ // guardrail-allow: unbounded -- aggregate count, bounded by the entityIds set
            where: {
                tenantId: ctx.tenantId,
                entityType,
                entityId: { in: entityIds },
            },
            select: {
                entityId: true,
                taskId: true,
                task: { select: { status: true } },
            },
        });
        for (const l of links) {
            let m = perEntity.get(l.entityId);
            if (!m) {
                m = new Map();
                perEntity.set(l.entityId, m);
            }
            m.set(l.taskId, l.task.status);
        }
        for (const [entityId, taskMap] of perEntity) {
            let done = 0;
            for (const status of taskMap.values()) {
                if (isCompletedStatus(status)) done++;
            }
            result.set(entityId, { total: taskMap.size, done });
        }
        return result;
    }

    static async listPaginated(db: PrismaTx, ctx: RequestContext, params: TaskListParams): Promise<PaginatedResponse<unknown>> {
        const limit = clampLimit(params.limit);
        const where = WorkItemRepository._buildWhere(ctx, params.filters);

        const cursorWhere = buildCursorWhere(params.cursor);
        if (cursorWhere) {
            if (where.AND) {
                (where.AND as Prisma.TaskWhereInput[]).push(cursorWhere as Prisma.TaskWhereInput);
            } else {
                where.AND = [cursorWhere as Prisma.TaskWhereInput];
            }
        }

        const items = await db.task.findMany({
            where,
            orderBy: CURSOR_ORDER_BY,
            take: limit + 1,
            select: taskListSelect,
        });

        const { trimmedItems, nextCursor, hasNextPage } = computePageInfo(items, limit);
        return { items: trimmedItems, pageInfo: { nextCursor, hasNextPage } };
    }

    private static _buildWhere(ctx: RequestContext, filters: TaskFilters = {}): Prisma.TaskWhereInput {
        // A diary record's container tasks are excluded from every list this
        // builds, which is four surfaces for one edit: `GET /tasks`,
        // `GET /farm-tasks` (via `listMyFarmTasks` → `listTasks`), the
        // assistant's `list_farm_tasks` (same route) and the cursor-paged
        // `listPaginated`. See `@/lib/operations/diary-container` for why the
        // marker is `treatmentGroupId` and why a lookup BY ID still resolves.
        const where: Prisma.TaskWhereInput = {
            tenantId: ctx.tenantId,
            ...EXCLUDE_DIARY_CONTAINERS,
        };
        const and: Prisma.TaskWhereInput[] = [];

        // Guarded on `.length`: a CLEARED facet must OMIT the filter —
        // `{ in: [] }` matches nothing and would blank the table.
        if (filters.status?.length) where.status = { in: filters.status };
        if (filters.type) where.type = filters.type as WorkItemType;
        if (filters.severity) where.severity = filters.severity as WorkItemSeverity;
        if (filters.priority) where.priority = filters.priority as WorkItemPriority;
        if (filters.assigneeUserId?.length) where.assigneeUserId = { in: filters.assigneeUserId };
        if (filters.due) {
            where.dueAt = dueWindow(filters.due);
            if (!filters.status?.length) where.status = { notIn: [...TERMINAL_WORK_ITEM_STATUSES] as WorkItemStatus[] };
        }
        if (filters.q) {
            and.push({
                OR: [
                    { title: { contains: filters.q, mode: 'insensitive' } },
                    { key: { contains: filters.q, mode: 'insensitive' } },
                ],
            });
        }
        if (filters.linkedEntityType && filters.linkedEntityId) {
            const viaLink: Prisma.TaskWhereInput = {
                links: {
                    some: {
                        entityType: filters.linkedEntityType as TaskLinkEntityType,
                        entityId: filters.linkedEntityId,
                    },
                },
            };
            // The PRACTICE branch that also matched the direct
            // `Task.practiceId` FK went with the GRC teardown — the
            // practice Tasks tab it existed for is deleted, and
            // TaskLinkEntityType.PRACTICE is dropped in phase 3.
            and.push(viaLink);
        }

        if (filters.onlyAssignedTo !== undefined) and.push({ assigneeUserId: filters.onlyAssignedTo });

        if (and.length) where.AND = and;
        return where;
    }

    static async getById(db: PrismaTx, ctx: RequestContext, id: string) {
        return db.task.findFirst({
            where: { id, tenantId: ctx.tenantId },
            include: {
                assignee: { select: { id: true, name: true, email: true } },
                createdBy: { select: { id: true, name: true, email: true } },
                reviewer: { select: { id: true, name: true, email: true } },
                links: { orderBy: { createdAt: 'desc' } },
                comments: {
                    orderBy: { createdAt: 'asc' },
                    include: { createdBy: { select: { id: true, name: true, email: true } } },
                },
                watchers: {
                    // `{ id, name }`, no email. NOTHING renders a watcher on
                    // either client — the web has no watcher surface at all and
                    // the native app shows `_count` only — so a full list of
                    // people's email addresses was being shipped on every task
                    // detail open, for no consumer, to a device that caches
                    // whole responses. It is empty across the tenant today,
                    // which is why nobody saw it; the first farm to add a
                    // watcher would have been the first to leak one.
                    //
                    // Raised by the native client, which could not tell what
                    // this carried precisely BECAUSE it had not modelled it —
                    // "does anything consume this field" is a question the
                    // consumer cannot always answer, so it belongs here.
                    include: { user: { select: { id: true, name: true } } },
                },
                _count: { select: { links: true, comments: true, watchers: true, evidence: true } },
            },
        });
    }

    static async create(db: PrismaTx, ctx: RequestContext, data: {
        title: string;
        type?: string;
        description?: string | null;
        severity?: string;
        priority?: string;
        source?: string;
        dueAt?: string | null;
        assigneeUserId?: string | null;
        reviewerUserId?: string | null;
        // Offline exactly-once handle (outbox-item id). Dedupe key for a
        // replayed FIELD_OPERATION create — see the Task.clientMutationId note.
        clientMutationId?: string | null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- caller-supplied JSON blob from Zod parse, typed as any at the usecase boundary
        metadataJson?: any;
    }) {
        // #102 item 2 — mint the `TSK-N` key from an atomic
        // per-tenant counter. The upsert compiles to a native
        // `INSERT … ON CONFLICT DO UPDATE`, so the increment is
        // race-free even under concurrent imports — unlike the
        // prior `db.task.count()` derivation, which raced the
        // unique `[tenantId, key]` index and scaled linearly with
        // tenant size.
        const seq = await db.taskKeySequence.upsert({
            where: { tenantId: ctx.tenantId },
            create: { tenantId: ctx.tenantId, lastValue: 1 },
            update: { lastValue: { increment: 1 } },
        });
        const key = `TSK-${seq.lastValue}`;

        return db.task.create({
            data: {
                tenantId: ctx.tenantId,
                key,
                title: data.title,
                description: data.description || null,
                type: (data.type as WorkItemType) ?? WorkItemType.TASK,
                severity: (data.severity as WorkItemSeverity) ?? WorkItemSeverity.MEDIUM,
                priority: (data.priority as WorkItemPriority) ?? WorkItemPriority.P2,
                source: (data.source as WorkItemSource) ?? WorkItemSource.MANUAL,
                dueAt: data.dueAt ? new Date(data.dueAt) : null,
                assigneeUserId: data.assigneeUserId || null,
                reviewerUserId: data.reviewerUserId || null,
                clientMutationId: data.clientMutationId || null,
                createdByUserId: ctx.userId,
                metadataJson: data.metadataJson != null ? data.metadataJson : Prisma.JsonNull,
            },
            include: {
                assignee: { select: { id: true, name: true, email: true } },
                createdBy: { select: { id: true, name: true, email: true } },
            },
        });
    }

    /**
     * Unassigned FARM_TASKs in bulk, each with one link. The `TSK-N` keys come
     * from the same counter as `create`, reserved in one increment, and are
     * how the inserted rows are found again: `createMany` returns no ids.
     */
    static async createManyLinked<
        T extends {
            title: string;
            dueAt: Date | null;
            metadataJson: unknown;
            entityType: TaskLinkEntityType;
            entityId: string;
        },
    >(db: PrismaTx, ctx: RequestContext, items: readonly T[]) {
        const seq = await db.taskKeySequence.upsert({
            where: { tenantId: ctx.tenantId },
            create: { tenantId: ctx.tenantId, lastValue: items.length },
            update: { lastValue: { increment: items.length } },
        });
        const first = seq.lastValue - items.length + 1;
        const keyed = items.map((item, i) => ({ ...item, key: `TSK-${first + i}` }));
        await db.task.createMany({
            data: keyed.map((t) => ({
                tenantId: ctx.tenantId,
                key: t.key,
                title: t.title,
                type: WorkItemType.FARM_TASK,
                dueAt: t.dueAt,
                createdByUserId: ctx.userId,
                metadataJson: t.metadataJson as Prisma.InputJsonValue,
            })),
        });
        const rows = await db.task.findMany({
            where: { tenantId: ctx.tenantId, key: { in: keyed.map((t) => t.key) } },
            select: { id: true, key: true },
            take: keyed.length,
        });
        const idByKey = new Map(rows.map((r) => [r.key, r.id]));
        const created = keyed.map((t) => ({ ...t, id: idByKey.get(t.key)! }));
        await db.taskLink.createMany({
            data: created.map((t) => ({
                tenantId: ctx.tenantId,
                taskId: t.id,
                entityType: t.entityType,
                entityId: t.entityId,
            })),
        });
        return created;
    }

    static async update(db: PrismaTx, ctx: RequestContext, id: string, data: {
        title?: string;
        description?: string | null;
        type?: string;
        severity?: string;
        priority?: string;
        dueAt?: string | null;
        reviewerUserId?: string | null;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- caller-supplied JSON blob from Zod parse, typed as any at the usecase boundary
        metadataJson?: any;
    }) {
        const existing = await db.task.findFirst({ where: { id, tenantId: ctx.tenantId } });
        if (!existing) return null;

        const updateData: Prisma.TaskUncheckedUpdateInput = {
            ...(data.title !== undefined && { title: data.title }),
            ...(data.description !== undefined && { description: data.description }),
            ...(data.type !== undefined && { type: data.type as WorkItemType }),
            ...(data.severity !== undefined && { severity: data.severity as WorkItemSeverity }),
            ...(data.priority !== undefined && { priority: data.priority as WorkItemPriority }),
            ...(data.dueAt !== undefined && { dueAt: data.dueAt ? new Date(data.dueAt) : null }),
            ...(data.reviewerUserId !== undefined && { reviewerUserId: data.reviewerUserId }),
            ...(data.metadataJson !== undefined && { metadataJson: data.metadataJson != null ? data.metadataJson : Prisma.JsonNull }),
        };
        return db.task.update({ where: { id }, data: updateData });
    }

    /**
     * The task as `setStatus` returns it — scalar columns, no relations.
     *
     * Exists so the ALREADY-APPLIED path of `setTaskStatus` can answer with
     * the same shape as the path that writes. It previously returned the row
     * loaded by `getById`, which carries `assignee`, `createdBy`, `reviewer`,
     * `comments`, `links`, `watchers` and `_count` — so a replay answered with
     * 32 keys where a real change answered with 25 (measured by the native
     * client, 2026-09-22).
     *
     * That divergence is worse than it sounds: the replay is the path that
     * only runs when the connection is bad, so the FATTER payload was served
     * exactly when bandwidth was worst, and on the branch least likely to be
     * exercised in testing.
     */
    static async findBareById(db: PrismaTx, ctx: RequestContext, id: string) {
        return db.task.findFirst({ where: { id, tenantId: ctx.tenantId } });
    }

    static async setStatus(db: PrismaTx, ctx: RequestContext, id: string, status: string, resolution?: string | null) {
        const existing = await db.task.findFirst({ where: { id, tenantId: ctx.tenantId } });
        if (!existing) return null;

        // `completedAt` tracks COMPLETED work, `resolution` tracks any
        // TERMINAL write — the two predicates are deliberately different.
        // A CANCELED item is terminal (it still owes the auditor a "why"),
        // but cancelling a job does not complete it, so it gets a
        // resolution and no completion timestamp.
        const updateData: Prisma.TaskUncheckedUpdateInput = {
            status: status as WorkItemStatus,
            completedAt: isCompletedStatus(status) ? new Date() : null,
        };
        if (isTerminalStatus(status) && resolution !== undefined) {
            updateData.resolution = resolution;
        }

        return db.task.update({ where: { id }, data: updateData });
    }

    static async assign(db: PrismaTx, ctx: RequestContext, id: string, assigneeUserId: string | null) {
        const existing = await db.task.findFirst({ where: { id, tenantId: ctx.tenantId } });
        if (!existing) return null;

        return db.task.update({
            where: { id },
            data: { assigneeUserId },
            include: { assignee: { select: { id: true, name: true, email: true } } },
        });
    }

    // ─── Metrics ───

    static async metrics(db: PrismaTx, ctx: RequestContext, onlyAssignedTo?: string) {
        const tenantId = ctx.tenantId;
        const assignee = onlyAssignedTo === undefined ? {} : { assigneeUserId: onlyAssignedTo };
        const whose = { tenantId, ...assignee };
        const now = new Date();
        const in7d = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
        const in30d = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
        const ago30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

        const openFilter = { notIn: [...TERMINAL_WORK_ITEM_STATUSES] as WorkItemStatus[] };

        const [byStatus, bySeverity, byType, overdueCount, due7dCount, due30dCount, total, recentCreated, recentResolved] = await Promise.all([
            db.task.groupBy({ by: ['status'], where: whose, _count: true }),
            db.task.groupBy({ by: ['severity'], where: whose, _count: true }),
            db.task.groupBy({ by: ['type'], where: whose, _count: true }),
            db.task.count({ where: { ...whose, dueAt: { lt: now }, status: openFilter } }),
            db.task.count({ where: { ...whose, dueAt: { gte: now, lte: in7d }, status: openFilter } }),
            db.task.count({ where: { ...whose, dueAt: { gte: now, lte: in30d }, status: openFilter } }),
            db.task.count({ where: whose }),
            db.task.count({ where: { ...whose, createdAt: { gte: ago30d } } }),
            // `resolved30d`. Reads the timestamp rather than the status so a
            // task resolved in-window and closed later still counts once, on
            // the day it was finished. Correct ONLY because `setStatus` /
            // `bulkSetStatus` stamp `completedAt` on COMPLETED statuses and
            // clear it otherwise — a CANCELED task has no timestamp and so
            // never lands in this count.
            db.task.count({ where: { ...whose, completedAt: { gte: ago30d } } }),
        ]);

        // GRC teardown: the "top practices with most open tasks" block
        // lived here. It was a groupBy on Task.practiceId plus a
        // db.practice.findMany — a LIVE query against a KILL model, reached
        // by both /tasks/metrics and /issues/metrics, so it would have 500'd
        // the moment phase 3 dropped the table. `topLinkedEntities` below
        // covers the surviving ASSET path.

        // Top linked entities (ASSET / RISK) with most open tasks.
        // Pushdown: groupBy + take 5 instead of loading every TaskLink
        // and aggregating in JS. The (`tenantId`, `entityType`,
        // `entityId`) composite index already on TaskLink covers this.
        const topLinkedRaw = await db.taskLink.groupBy({
            by: ['entityType', 'entityId'],
            where: {
                tenantId,
                entityType: { in: [TaskLinkEntityType.ASSET] },
                task: { ...assignee, status: openFilter },
            },
            _count: true,
            orderBy: { _count: { entityId: 'desc' } },
            take: 5,
        });
        const topLinkedEntities = topLinkedRaw.map((r) => ({
            entityType: r.entityType as string,
            entityId: r.entityId,
            count: r._count,
        }));

        return {
            total,
            byStatus: Object.fromEntries(byStatus.map(r => [r.status, r._count])),
            bySeverity: Object.fromEntries(bySeverity.map(r => [r.severity, r._count])),
            byType: Object.fromEntries(byType.map(r => [r.type, r._count])),
            overdue: overdueCount,
            dueIn7d: due7dCount,
            dueIn30d: due30dCount,
            trend: { created30d: recentCreated, resolved30d: recentResolved },
            topLinkedEntities,
        };
    }

    /**
     * List ROWS for a known id set, newest first (#2463).
     *
     * Distinct from {@link listByIds} below, which is the BULK status path and
     * projects a handful of scalars. Same shape of input, different question:
     * that one validates transitions, this one renders a list.
     *
     * Distinct from {@link list} because the ORDER is a different contract.
     * `list` sorts by `CURSOR_ORDER_BY` (priority, then date) because the Tasks
     * page is a work queue. A parcel's task history is a history, so it reads
     * newest-first.
     *
     * **The order is TOTAL, deliberately.** `createdAt` alone is not — a
     * treatment writes several tasks at once, which is precisely this read's
     * common case, so same-millisecond rows would order arbitrarily. The
     * caller takes `cap + 1` and slices to detect truncation, so an unstable
     * order would drop a different row on each request and a client diffing
     * the list would see rows appear and vanish with nothing having changed.
     * `id` breaks the tie.
     *
     * **`deletedAt: null` is load-bearing.** `list` gets it from
     * `_buildWhere`; this is a raw `findMany` and would otherwise show
     * soft-deleted tasks in a parcel's history — rows the Tasks page itself
     * hides.
     */
    static async listRowsByIds(
        db: PrismaTx,
        ctx: RequestContext,
        ids: readonly string[],
        options: { take: number },
    ) {
        // A valid `{ id: { in: [] } }` matches nothing, but issuing it is a
        // round trip to learn what the caller already knows.
        if (ids.length === 0) return [];
        return db.task.findMany({
            where: {
                tenantId: ctx.tenantId,
                id: { in: [...ids] },
                deletedAt: null,
                // Its one caller is `listTasksForParcel` — a parcel's TASK
                // LIST, not a by-id resolution, despite the name. The sibling
                // `listResolutionsByIds` over the same id set deliberately
                // does NOT filter: that one builds the parcel's comment and
                // closing-note history, and a note somebody typed is
                // information whatever its container is for.
                ...EXCLUDE_DIARY_CONTAINERS,
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            select: taskListSelect,
            take: options.take,
        });
    }

    /**
     * The closing notes of a known task set, for a parcel's history (#2474).
     *
     * A `RESOLUTION` row in that history is `Task.resolution` — there is no
     * separate table and no author column, which is why the response omits an
     * author for this kind rather than attributing it to somebody the data
     * does not name.
     *
     * `resolution: { not: null }` is safe on an ENCRYPTED column because the
     * ciphertext is non-null exactly when the plaintext is. A `contains` or an
     * equality filter would NOT be — it would compare against ciphertext — so
     * do not extend this filter without reading `docs/epic-b-encryption.md`.
     *
     * `completedAt` is the time the history shows. It can be null on a task
     * that carries a resolution without a terminal status, so the caller falls
     * back rather than dropping the row.
     */
    static async listResolutionsByIds(
        db: PrismaTx,
        ctx: RequestContext,
        taskIds: readonly string[],
        take: number,
    ) {
        if (taskIds.length === 0) return [];
        return db.task.findMany({
            where: {
                tenantId: ctx.tenantId,
                id: { in: [...taskIds] },
                deletedAt: null,
                resolution: { not: null },
            },
            select: {
                id: true,
                key: true,
                title: true,
                resolution: true,
                completedAt: true,
                updatedAt: true,
            },
            orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
            take,
        });
    }

    // ─── Bulk ───

    /**
     * Audit Coherence S8 (2026-05-24) — fetch the current
     * status of a known set of task ids in ONE query so the bulk
     * status-change path can validate every transition before any
     * row is written. Empty input returns []; ids missing from the
     * result imply "not in tenant / soft-deleted" — the caller
     * surfaces a notFound rather than silently skipping.
     */
    static async listByIds(db: PrismaTx, ctx: RequestContext, taskIds: string[]) {
        if (taskIds.length === 0) return [];
        // Bounded by request payload size (taskIds.length); the bulk
        // endpoint enforces a max batch size upstream, so this is
        // structurally bounded without a `take:` literal.
        return db.task.findMany({ // guardrail-allow: unbounded
            where: {
                id: { in: taskIds },
                tenantId: ctx.tenantId,
                deletedAt: null,
            },
            select: { id: true, status: true, createdByUserId: true, assigneeUserId: true },
        });
    }

    static async bulkAssign(db: PrismaTx, ctx: RequestContext, taskIds: string[], assigneeUserId: string | null) {
        return db.task.updateMany({
            where: { id: { in: taskIds }, tenantId: ctx.tenantId },
            data: { assigneeUserId },
        });
    }

    /**
     * Bulk sibling of `setStatus`, and deliberately byte-for-byte the same
     * `completedAt` / `resolution` rule — a task must not end up with a
     * different timestamp depending on whether it was closed one-at-a-time
     * or from the list page's checkbox column.
     *
     * Clearing `completedAt` on a non-completed target used to look unsafe
     * here ("updateMany writes one payload to every row, so it would wipe
     * the real timestamp off a row that is already terminal"). It isn't:
     * both callers (`bulkSetTaskStatus`, issue `bulkSetStatus`) run the S8
     * all-or-nothing transition gate FIRST, and CLOSED / CANCELED have no
     * outgoing transitions at all. The only terminal row that can legally
     * reach a non-completed target is RESOLVED → IN_PROGRESS — a genuine
     * re-open, where clearing the stamp is exactly right. Leaving it would
     * reproduce the single-row bug the sibling `setStatus` test names:
     * a visibly-open task that keeps counting as completed work.
     */
    static async bulkSetStatus(db: PrismaTx, ctx: RequestContext, taskIds: string[], status: string, resolution?: string | null) {
        const updateData: Prisma.TaskUncheckedUpdateManyInput = {
            status: status as WorkItemStatus,
            completedAt: isCompletedStatus(status) ? new Date() : null,
        };
        if (isTerminalStatus(status) && resolution !== undefined) {
            updateData.resolution = resolution;
        }
        return db.task.updateMany({
            where: { id: { in: taskIds }, tenantId: ctx.tenantId },
            data: updateData,
        });
    }

    static async bulkSetDueDate(db: PrismaTx, ctx: RequestContext, taskIds: string[], dueAt: string | null) {
        return db.task.updateMany({
            where: { id: { in: taskIds }, tenantId: ctx.tenantId },
            data: { dueAt: dueAt ? new Date(dueAt) : null },
        });
    }
}

// ─── TaskLink Repository ───

export class TaskLinkRepository {
    static async listByTask(db: PrismaTx, ctx: RequestContext, taskId: string) {
        return db.taskLink.findMany({
            where: { taskId, tenantId: ctx.tenantId },
            orderBy: { createdAt: 'desc' },
        });
    }

    /**
     * The parcel ids a task links to, via `entityType: PARCEL` links only.
     *
     * Filtered in the DATABASE rather than by reading `listByTask` and
     * filtering in memory, because a task's links are mixed — ASSET, EVIDENCE,
     * FILE, LOCATION, EQUIPMENT, PLANTING — and a parcel map wants one kind.
     *
     * A `LOCATION` link is deliberately NOT expanded into that location's
     * parcels. It would roughly be what a caller wants, and "roughly" is the
     * problem: nobody has decided whether linking a location means "all its
     * parcels, as they are now" or "the parcels it had when linked", and those
     * differ the moment a parcel is added. Left undone rather than guessed.
     *
     * `take` is a real bound, not a formality: the unique constraint is
     * `(tenantId, taskId, entityType, entityId)`, so this is one row per
     * distinct parcel and 500 distinct parcels on a single task is already far
     * past anything a field map can render.
     */
    static async listParcelIdsByTask(db: PrismaTx, ctx: RequestContext, taskId: string): Promise<string[]> {
        const rows = await db.taskLink.findMany({
            where: { taskId, tenantId: ctx.tenantId, entityType: TaskLinkEntityType.PARCEL },
            select: { entityId: true },
            take: 500,
        });
        return rows.map((r) => r.entityId);
    }

    /**
     * The INVERSE of {@link listParcelIdsByTask}: every task linked to one
     * parcel through a `PARCEL` task link.
     *
     * Covered exactly by `@@index([tenantId, entityType, entityId])`, which
     * `TaskLink` already carries — this read needed no schema change.
     *
     * Returns no duplicates, and that is a property of the schema rather than
     * of this query: `@@unique([tenantId, taskId, entityType, entityId])` means
     * one row per (task, parcel). The SIBLING source does duplicate, so the
     * caller deduplicates anyway — see `parcelTaskIds`.
     *
     * `take` is a real bound, unlike its mirror's. `listParcelIdsByTask` bounds
     * the parcels of ONE task, where 500 is already absurd. This bounds the
     * tasks of one parcel over the parcel's whole life, which genuinely
     * accumulates: a decade of sprays, fertilising, scouting and harvest on one
     * field is a four-figure number. The caller reports truncation rather than
     * silently serving a prefix.
     */
    static async listTaskIdsByParcel(
        db: PrismaTx,
        ctx: RequestContext,
        parcelId: string,
        take: number,
    ): Promise<string[]> {
        const rows = await db.taskLink.findMany({
            where: { tenantId: ctx.tenantId, entityType: TaskLinkEntityType.PARCEL, entityId: parcelId },
            select: { taskId: true },
            take,
        });
        return rows.map((r) => r.taskId);
    }

    /**
     * The PARCEL links of MANY tasks at once, as `(taskId, parcelId)` pairs
     * (#2474).
     *
     * Batched rather than looped. A MECHANISATOR's queue is up to 200 rows and
     * the map needs every row's parcels, so the per-task read this replaces
     * would be 200 round trips — and `query-shape-guardrails`' D1 layer bans a
     * Prisma read inside a loop for exactly that reason.
     *
     * Covered by `@@index([tenantId, taskId])`, the same index the per-task
     * read uses; an `IN` over task ids is the same access path with a wider
     * key list.
     *
     * `take` bounds the PAIR count, not the task count: one task can link
     * several parcels, so the ceiling is tasks x parcels-per-task. Returned as
     * pairs rather than grouped because grouping is the caller's business and
     * the caller already has the task order.
     */
    static async listParcelIdsByTasks(
        db: PrismaTx,
        ctx: RequestContext,
        taskIds: readonly string[],
        take: number,
    ): Promise<Array<{ taskId: string; parcelId: string }>> {
        if (taskIds.length === 0) return [];
        const rows = await db.taskLink.findMany({
            where: {
                tenantId: ctx.tenantId,
                entityType: TaskLinkEntityType.PARCEL,
                taskId: { in: [...taskIds] },
            },
            select: { taskId: true, entityId: true },
            take,
        });
        return rows.map((r) => ({ taskId: r.taskId, parcelId: r.entityId }));
    }

    static async link(db: PrismaTx, ctx: RequestContext, taskId: string, entityType: string, entityId: string, relation?: string) {
        return db.taskLink.create({
            data: {
                tenantId: ctx.tenantId,
                taskId,
                entityType: entityType as TaskLinkEntityType,
                entityId,
                relation: (relation as TaskLinkRelation) ?? TaskLinkRelation.RELATES_TO,
            },
        });
    }

    /**
     * Returns the DELETED ROW, not `true` (#2109).
     *
     * The pre-read already exists — it is the tenant scope, since
     * `delete({ where: { id } })` runs unscoped and without it any link id is
     * deletable cross-tenant. It was being discarded, which left
     * `removeTaskLink` unable to say WHAT was unlinked: its audit row carried
     * `category: 'relationship'` with no `targetEntity` and no `targetId`, so
     * the record said a link was removed and not which.
     *
     * `null` still means "not yours or not there", so the caller's truthiness
     * check is unchanged.
     */
    static async unlink(db: PrismaTx, ctx: RequestContext, linkId: string) {
        const link = await db.taskLink.findFirst({ where: { id: linkId, tenantId: ctx.tenantId } });
        if (!link) return null;
        await db.taskLink.delete({ where: { id: linkId } });
        return link;
    }
}

// ─── TaskComment Repository ───

export class TaskCommentRepository {
    static async listByTask(db: PrismaTx, ctx: RequestContext, taskId: string) {
        return db.taskComment.findMany({
            where: { taskId, tenantId: ctx.tenantId },
            orderBy: { createdAt: 'asc' },
            // `WITH_AUTHOR`, not a second inline copy. That constant exists so
            // the author shape cannot diverge between reads, and this was
            // already the divergence it warns about (#2474).
            include: TaskCommentRepository.WITH_AUTHOR,
        });
    }

    /**
     * The `createdBy` expansion every read of a comment returns.
     *
     * Named once because a REPLAY has to hand back the same shape as the
     * original write. `add` and `findByClientMutationId` are the two ways a
     * caller receives a comment, and if their includes diverged a retried post
     * would return an object missing `createdBy` — a difference the first
     * attempt's success would hide.
     */
    private static readonly WITH_AUTHOR = {
        createdBy: { select: { id: true, name: true, email: true } },
    } as const;

    /**
     * The comments of MANY tasks at once, newest first (#2474).
     *
     * Batched because a parcel's history spans every task that touched it —
     * up to the parcel-tasks cap — and the per-task read would be one request
     * per task on the phone, which is the whole reason this exists. Covered by
     * `@@index([tenantId, taskId])`, the same index `listByTask` uses.
     *
     * Uses `WITH_AUTHOR` rather than a third inline copy of the include, which
     * is what that constant's docblock asks for.
     *
     * `body` is ENCRYPTED at rest and arrives decrypted because this goes
     * through the Prisma client extension. That is also why the task-id set is
     * resolved separately rather than by a raw anti-join: raw SQL would hand
     * back ciphertext.
     */
    static async listByTasks(
        db: PrismaTx,
        ctx: RequestContext,
        taskIds: readonly string[],
        take: number,
    ) {
        if (taskIds.length === 0) return [];
        return db.taskComment.findMany({
            where: { tenantId: ctx.tenantId, taskId: { in: [...taskIds] } },
            // Total order: `createdAt` alone ties when a client posts twice in
            // the same millisecond, and the caller merges these with
            // resolutions and then slices, so an unstable order would move the
            // boundary between requests.
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            include: {
                ...TaskCommentRepository.WITH_AUTHOR,
                // The task's own identity, through the relation rather than a
                // third read joined in memory. A parcel's history labels each
                // row with the task it belongs to, and `TaskComment` carries
                // only the id.
                task: { select: { key: true, title: true } },
            },
            take,
        });
    }

    static async add(
        db: PrismaTx,
        ctx: RequestContext,
        taskId: string,
        body: string,
        clientMutationId?: string | null,
    ) {
        return db.taskComment.create({
            data: {
                tenantId: ctx.tenantId,
                taskId,
                body,
                createdByUserId: ctx.userId,
                clientMutationId: clientMutationId || null,
            },
            include: TaskCommentRepository.WITH_AUTHOR,
        });
    }

    /**
     * The comment a replayed request already posted, or null.
     *
     * Scoped to `taskId` as well as the unique pair, and that is deliberate.
     * `clientMutationId` is unique per TENANT, not per task, so a client that
     * reused one key across two tasks would otherwise be handed the comment it
     * posted on the OTHER task — and would mark its outbox item delivered on
     * the strength of it. Scoping means that case returns null, the P2002 is
     * rethrown, and the client learns its key is wrong instead of silently
     * losing a comment. Same argument `createFarmTask` makes for scoping its
     * replay read to `type: 'FARM_TASK'`.
     */
    static async findByClientMutationId(
        db: PrismaTx,
        ctx: RequestContext,
        taskId: string,
        clientMutationId: string,
    ) {
        return db.taskComment.findFirst({
            where: { tenantId: ctx.tenantId, taskId, clientMutationId },
            include: TaskCommentRepository.WITH_AUTHOR,
        });
    }
}

