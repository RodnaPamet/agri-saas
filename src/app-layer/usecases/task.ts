import type { TaskLinkEntityType } from '@prisma/client';
import { STOCK_REVERSAL_TX } from './stock-consumption';
import { lockUsesOfTasks, syncInputConsumption } from './stock-use-sync';
import { RequestContext } from '../types';
import { WorkItemRepository, TaskLinkRepository, TaskCommentRepository, TaskFilters, TaskListParams, taskListSelect } from '../repositories/WorkItemRepository';
import { ParcelRepository, type ParcelSummaryGeo } from '../repositories/ParcelRepository';
import { assertCanDeleteTask, assertCanDeleteTasks, assertCanEditTasks,
    assertCanReadTasks,
    assertCanWriteTasks,
    assertCanCommentOnTasks,
    assertCanEditTask,
    canDeleteTask,
    seesOwnTasksOnly,
} from '../policies/task.policies';
import { logEvent } from '../events/audit';
import { evidenceRef } from '@/lib/audit/subject-refs';
import { assertActiveMembers } from '../policies/member.policies';
import { assertNotWithheld, isWithheld } from '../policies/common';
import { findActiveRecipient } from '../notifications/active-recipients';
import { resolveRecipientLocale } from '@/lib/email/recipient-locale';
import { enqueueEmail } from '../notifications/enqueue';
import { createTaskDueNotification } from '../notifications/task-due';
import { createAssignmentNotification } from '../notifications/assignment';
import { runInTenantContext } from '@/lib/db-context';
import { enqueue } from '@/app-layer/jobs/queue';
import { isUniqueViolation } from '@/lib/errors/prisma';
import { env } from '@/env';
import { badRequest, codedBadRequest, codedConflict, codedNotFound } from '@/lib/errors/types';
import { sanitizePlainText } from '@/lib/security/sanitize';
import { validateTaskMetadata } from '../schemas/json-columns.schemas';
import { logger } from '@/lib/observability/logger';
import {
    createBulkTaskSummaryNotification,
    type BulkTaskSummaryKind,
} from '@/app-layer/notifications/bulk-task-summary';
import type { PaginatedResponse } from '@/lib/dto/pagination';
import { cachedListRead, bumpEntityCacheVersion } from '@/lib/cache/list-cache';
import type { PrismaTx } from '@/lib/db-context';
import {
    checkWorkItemTransition,
    formatTransitionError,
    transitionErrorCode,
    transitionErrorParams,
    isTerminalStatus,
} from '../domain/work-item-status';
import { getSlaStatus } from '../services/sla';

// GRC teardown phase 2 (operator decision A6). `validateTypeRelevance`
// lived here: AUDIT_FINDING / PRACTICE_GAP had to carry a practiceId or a
// PRACTICE / FRAMEWORK_REQUIREMENT link, and INCIDENT an ASSET / PRACTICE
// one, checked on the move to RESOLVED / CLOSED. All three task types are
// gone and so are Practice and FrameworkRequirement, and the surviving
// TASK / IMPROVEMENT returned on the function's first line — so it was a
// total no-op, not a shrunken rule.

// ─── List / Get ───

/**
 * A person's own assigned work stays readable when their custom role has the
 * task list switched off — `setTaskStatus` lets an assignee finish their task
 * whatever their role, and nobody can finish what they cannot open.
 */
async function assertMayReadTask(ctx: RequestContext, taskId: string) {
    if (isWithheld(ctx, 'tasks.view')) {
        const own = await runInTenantContext(ctx, (db) =>
            db.task.findFirst({
                where: { id: taskId, tenantId: ctx.tenantId, assigneeUserId: ctx.userId },
                select: { id: true },
            }),
        );
        if (own) return;
    }
    assertCanReadTasks(ctx);
    await assertOperatorMayOpenTask(ctx, taskId);
}

/**
 * A machine operator opens their own tasks, and any task on a parcel, which
 * that parcel's screen lists for them. The rest answer as a task that does not
 * exist, so an id cannot be tried to see whether it is somebody's. Nobody else
 * is asked anything.
 *
 * `tx` for a caller already inside a transaction.
 */
export async function assertOperatorMayOpenTask(ctx: RequestContext, taskId: string, tx?: PrismaTx) {
    if (!seesOwnTasksOnly(ctx)) return;
    const mayOpen = async (db: PrismaTx) => {
        const own = await db.task.findFirst({
            where: { id: taskId, tenantId: ctx.tenantId, assigneeUserId: ctx.userId },
            select: { id: true },
        });
        return own !== null || (await taskParcelIds(db, ctx, taskId)).length > 0;
    };
    const seen = tx ? await mayOpen(tx) : await runInTenantContext(ctx, mayOpen);
    if (!seen) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
}

/** What this person may list, whatever the request asked for. */
function mayList(ctx: RequestContext, filters: TaskFilters = {}): TaskFilters {
    return seesOwnTasksOnly(ctx) ? { ...filters, onlyAssignedTo: ctx.userId } : filters;
}

export async function listTasks(
    ctx: RequestContext,
    asked: TaskFilters = {},
    options: { take?: number } = {},
) {
    // Before the cache key is built from it: two people's lists are two entries.
    const filters = mayList(ctx, asked);
    // "Mine" and nothing wider — see `assertMayReadTask`.
    const mineOnly =
        filters.assigneeUserId?.length === 1 && filters.assigneeUserId[0] === ctx.userId;
    if (!(mineOnly && isWithheld(ctx, 'tasks.view'))) assertCanReadTasks(ctx);
    const rows = await cachedListRead({
        ctx,
        entity: 'task',
        operation: 'list',
        // `take` must be in the cache key — bounded and unbounded
        // results have different shapes; sharing a key would let a
        // bounded SSR fetch poison the unbounded API GET cache.
        params: options.take ? { ...filters, _take: options.take } : filters,
        // #2406 — the key carries no projection otherwise, so a payload built
        // by the PREVIOUS `select` is served to new code for up to the TTL
        // after a deploy. That is how `mayDelete` came to deny everyone for a
        // minute: it is computed from two fields a stale payload lacks.
        projection: taskListSelect,
        loader: () =>
            runInTenantContext(ctx, (db) =>
                WorkItemRepository.list(db, ctx, filters, options),
            ),
    });
    return withMayDelete(ctx, rows);
}

/**
 * Add `mayDelete` to list rows, and strip the two fields it was computed from
 * (#2395).
 *
 * ## It runs AFTER the cache, and that is the whole design
 *
 * `cachedListRead`'s key is
 * `prefix:entity:operation:tenantId:vN:filterHash` — tenant, filters and a
 * version counter, and **no caller**. So a per-caller value inside the cached
 * payload would be served to every other user of the same tenant and filters
 * for the TTL: a non-creator shown a control that then 403s, or worse a creator
 * shown none and losing a delete they are entitled to.
 *
 * What the cache holds is therefore the ROW facts — `createdByUserId` and
 * `treatmentGroupId`, both caller-independent — and the decision is made here,
 * per request, on the way out.
 *
 * The journal list has the same flags and no such hazard because it is not
 * cached at all: `listLogEntriesPaginated` goes straight to the repository. So
 * there was no precedent to copy, and copying its placement would have been the
 * bug.
 *
 * ## Why one flag for two refusals
 *
 * `canDeleteTask` covers the authorization gates; `treatmentGroupId === null`
 * covers the routing one (`TASK_BELONGS_TO_TREATMENT`, 409, which binds admins
 * too). A client does not want to know which of three reasons applies — it
 * wants to know whether to draw the control, which is the argument the journal
 * row's own comment makes for combining its 403 and 409 arms.
 */
function withMayDelete<T extends { createdByUserId: string; treatmentGroupId: string | null }>(
    ctx: RequestContext,
    rows: T[],
): Array<Omit<T, 'createdByUserId' | 'treatmentGroupId'> & { mayDelete?: boolean }> {
    return rows.map((row) => {
        const { createdByUserId, treatmentGroupId, ...rest } = row;
        // ## A row without the inputs gets NO flag, rather than a false one
        //
        // #2406. `createdByUserId` is non-null in the schema, so `undefined`
        // means the field was not PROJECTED — a payload cached by an older
        // `select`, which the key could not distinguish before this change.
        // `treatmentGroupId` is checked for absence rather than falsiness
        // because `null` is its ordinary value and means "not a treatment".
        //
        // Computing the flag from that row yields `false` on every arm, for
        // everyone, administrators included: `undefined === ctx.userId` is
        // false and `undefined === null` is false. That is the strongest
        // possible claim from no evidence, and the client treats `false` as a
        // hard denial.
        //
        // Omitting it instead routes the gap through the contract already
        // written for exactly this: both schema descriptions say an ABSENT
        // field is a row cached before the field existed, and that a client
        // must read `mayDelete === false`, never `!mayDelete`. So absent
        // degrades to "offered", the server re-checks, and the cost is one
        // refusal rather than a farmer losing their own row.
        if (createdByUserId === undefined || treatmentGroupId === undefined) {
            return rest as Omit<T, 'createdByUserId' | 'treatmentGroupId'>;
        }
        return {
            ...rest,
            mayDelete: canDeleteTask(ctx, { createdByUserId }) && treatmentGroupId === null,
        };
    });
}

export async function listTasksPaginated(ctx: RequestContext, asked: TaskListParams) {
    assertCanReadTasks(ctx);
    const params = { ...asked, filters: mayList(ctx, asked.filters) };
    const page = (await cachedListRead({
        ctx,
        entity: 'task',
        operation: 'listPaginated',
        params,
        // Same select, same reason — see the sibling above (#2406).
        projection: taskListSelect,
        loader: () =>
            runInTenantContext(ctx, (db) =>
                WorkItemRepository.listPaginated(db, ctx, params),
            ),
    })) as PaginatedResponse<{ createdByUserId: string; treatmentGroupId: string | null }>;
    // Decorated on the way OUT, after the cache — see `withMayDelete`. Both list
    // routes get the flag, because a client should not have to know which of
    // them it is talking to in order to know whether to draw a delete.
    return { ...page, items: withMayDelete(ctx, page.items) };
}

export async function getTask(ctx: RequestContext, taskId: string) {
    await assertMayReadTask(ctx, taskId);
    return runInTenantContext(ctx, async (db) => {
        const task = await WorkItemRepository.getById(db, ctx, taskId);
        if (!task) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        // Audit Coherence S8 (2026-05-24) — attach the derived SLA
        // status alongside the raw row. The service is pure (severity
        // + createdAt + currentStatus); no extra query, no schema
        // column. Frontend reads `sla.label` to render the breach
        // pill; auditors see triage vs resolve breach booleans.
        return {
            ...task,
            sla: getSlaStatus(task.severity, task.createdAt, task.status),
        };
    });
}

// ─── Create ───


/**
 * `suppressAssignmentNotification` (#1740): skip the "you have been assigned"
 * email and bell.
 *
 * For a task that records work ALREADY DONE by the person creating it — the
 * two-step diary treatment — where an assignment notice would tell the farmer
 * about work they had just finished typing in.
 *
 * Narrow on purpose. The general case is #1755: nothing here compares
 * `assigneeUserId` against `ctx.userId`, so ANY self-assignment mails and
 * bells the actor today. If that is fixed generally this flag becomes
 * redundant and should go rather than remain as a second way to say it.
 *
 * Kept HERE rather than on the field because
 * `tests/guards/notif-task-due-emit-coverage.test.ts` slices a fixed 1800
 * characters from this signature and asserts `emitTaskDueNotification` is
 * inside it — a long comment within the input type pushes the call out of
 * that window and reddens a guard about behaviour this does not change.
 */
export async function createTask(ctx: RequestContext, input: {
    title: string;
    type?: string;
    description?: string | null;
    severity?: string;
    priority?: string;
    source?: string;
    dueAt?: string | null;
    assigneeUserId?: string | null;
    reviewerUserId?: string | null;
    clientMutationId?: string | null;
    metadataJson?: unknown;
    /** Skip the assignment email + bell — see the note above this function. */
    suppressAssignmentNotification?: boolean;
}) {
    assertCanWriteTasks(ctx, 'create');
    // Handing the new task to somebody else is an assignment; keeping it is not.
    if (input.assigneeUserId && input.assigneeUserId !== ctx.userId) {
        assertCanWriteTasks(ctx, 'assign');
    }
    const result = await runInTenantContext(ctx, async (db) => {
        await assertActiveMembers(db, ctx, input.assigneeUserId, input.reviewerUserId);
        // Validate metadataJson on write
        if (input.metadataJson !== undefined) {
            input.metadataJson = validateTaskMetadata(input.metadataJson);
        }
        // `description` is an ENCRYPTED_FIELDS column, and encryption
        // protects confidentiality at rest — not the renderers that decrypt
        // it. A PDF export, an audit-pack share link or an SDK consumer
        // reading the row verbatim all get whatever was stored, so the
        // sanitise has to happen HERE, at the write, not at one render site.
        const task = await WorkItemRepository.create(db, ctx, {
            ...input,
            ...(input.description !== undefined && input.description !== null
                ? { description: sanitizePlainText(input.description) }
                : {}),
        });

        await logEvent(db, ctx, {
            action: 'TASK_CREATED',
            entityType: 'Task',
            entityId: task.id,
            details: `Created task ${task.key}: ${task.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Task', operation: 'created', summary: 'TASK_CREATED' },
            metadata: { type: input.type, severity: input.severity, priority: input.priority },
        });


        // Enqueue email to assignee if set
        if (input.assigneeUserId && !input.suppressAssignmentNotification) {
            await enqueueTaskAssignedNotification(db, ctx, task.id, task.title, task.key, input.type || 'TASK', input.assigneeUserId);
        }

        return task;
    });
    // In-app TASK_DUE notification if the new task is already assigned
    // and due within a reminder window. Runs AFTER the task
    // transaction commits — see `emitTaskDueNotification`.
    await emitTaskDueNotification(ctx, result);
    // PR-A 2026-05-27 — also fire the in-app TASK_ASSIGNED bell.
    // Pre-PR-A, only the email path ran on create-with-assignee, so
    // the bell stayed silent until the task entered a due-window.
    if (result.assigneeUserId && !input.suppressAssignmentNotification) {
        await emitTaskAssignedNotification(ctx, result);
    }
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

export interface LinkedTaskInput {
    title: string;
    dueAt: Date | null;
    metadataJson: Record<string, unknown>;
    entityType: TaskLinkEntityType;
    entityId: string;
}

/**
 * Create FARM_TASKs in bulk, each linked to one record, on the CALLER's
 * transaction. For a generator that must decide what is missing and create it
 * under one lock, which `createTask` + `addTaskLink` (a transaction each)
 * cannot do.
 *
 * Unassigned only: assigning is what mails and bells somebody, and a generator
 * must not do that a thousand times. The caller bumps the task cache after it
 * commits.
 */
export async function createTasksLinkedOnTx(
    db: PrismaTx,
    ctx: RequestContext,
    items: readonly LinkedTaskInput[],
): Promise<number> {
    assertCanWriteTasks(ctx, 'create');
    if (items.length === 0) return 0;
    const tasks = await WorkItemRepository.createManyLinked(
        db,
        ctx,
        items.map((i) => ({ ...i, metadataJson: validateTaskMetadata(i.metadataJson) })),
    );
    for (const task of tasks) {
        await logEvent(db, ctx, {
            action: 'TASK_CREATED',
            entityType: 'Task',
            entityId: task.id,
            details: `Created task ${task.key}: ${task.title}, linked to ${task.entityType} ${task.entityId}`,
            detailsJson: {
                category: 'entity_lifecycle',
                entityName: 'Task',
                operation: 'created',
                after: { linkedTo: task.entityType, linkedId: task.entityId },
                summary: 'TASK_CREATED',
            },
            metadata: { type: 'FARM_TASK', entityType: task.entityType, entityId: task.entityId },
        });
    }
    return tasks.length;
}

// ─── Update ───

export async function updateTask(ctx: RequestContext, taskId: string, patch: {
    title?: string;
    description?: string | null;
    type?: string;
    severity?: string;
    priority?: string;
    dueAt?: string | null;
    reviewerUserId?: string | null;
    metadataJson?: unknown;
}) {
    assertCanWriteTasks(ctx, 'edit');
    const result = await runInTenantContext(ctx, async (db) => {
        // Creator-or-admin (#2169), decided INSIDE the transaction because it
        // needs the row. Loaded before any write so a refusal changes nothing,
        // and `getById` is tenant-scoped so a cross-tenant id is a not-found
        // rather than a forbidden — which is the existing behaviour and the
        // right one: it discloses nothing about another farm's tasks.
        const existing = await WorkItemRepository.getById(db, ctx, taskId);
        await assertActiveMembers(db, ctx, patch.reviewerUserId);
        if (!existing) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        assertCanEditTask(ctx, existing);

        // Validate metadataJson on write
        if (patch.metadataJson !== undefined) {
            patch.metadataJson = validateTaskMetadata(patch.metadataJson);
        }
        // Same reasoning as createTask — an edit can introduce markup just
        // as easily as the original write.
        if (patch.description !== undefined && patch.description !== null) {
            patch.description = sanitizePlainText(patch.description);
        }
        const task = await WorkItemRepository.update(db, ctx, taskId, patch);
        if (!task) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        await logEvent(db, ctx, {
            action: 'TASK_UPDATED',
            entityType: 'Task',
            entityId: taskId,
            details: 'Updated task fields',
            detailsJson: { category: 'entity_lifecycle', entityName: 'Task', operation: 'updated', summary: 'TASK_UPDATED' },
            // Which fields, not their contents: `description` is encrypted on
            // the task and this row is not.
            metadata: { changedFields: Object.keys(patch) },
        });
        return task;
    });
    // A rescheduled `dueAt` may move the task into a reminder window —
    // re-evaluate the in-app notification after the commit.
    await emitTaskDueNotification(ctx, result);
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

// ─── Delete ───
//
// SOFT: `flagTasksDeleted` writes `deletedAt`, and the row stays. `Task` is in
// `SOFT_DELETE_MODELS`, which is what hides the flagged row from every read.
//
// Until 2026-12-24 both calls said `delete` and the extension
// (`src/lib/prisma.ts:459`) turned them into the same flag. How that read as a
// hard delete, twice, is #2242.
//
// **Nothing cascades**, because an update is not a delete. `TaskComment`,
// `TaskLink`, `TaskWatcher` and `OperationParcel` all declare
// `onDelete: Cascade` and none of it fires — so the БАБХ register lines a
// FIELD_OPERATION task owns SURVIVE this call untouched.
//
// Gated on write permission AND creator-or-admin (#2187,
// `assertCanDeleteTask`) — the same tier as edit — and audited. The rows are
// erased later by `purgeSoftDeletedOlderThan`, which iterates
// `SOFT_DELETE_MODELS` with raw SQL that deliberately bypasses the extension.
/**
 * A treatment's task may not be deleted through the TASK route (#2220).
 *
 * ## The original justification was FALSE, and is corrected here
 *
 * This guard was written on the claim that the task delete destroys register
 * lines: four child models declare `onDelete: Cascade`, `OperationParcel`
 * among them, and those rows ARE the lines the БАБХ ДНЕВНИК prints.
 *
 * The cascades are real and none of them fire. `Task` is in
 * `SOFT_DELETE_MODELS`, so the delete is an UPDATE, and an update cascades
 * nothing — the register lines survive this call untouched. #2242 records how
 * that went unnoticed through a source-reading guard and a mock-injecting
 * unit test, both green.
 *
 * ## The REASON changed on 2026-10-24, and the refusal survived it
 *
 * This guard was written when `deleteDiaryTreatment` was soft and restorable,
 * and its argument was recoverability: one route destroyed register lines,
 * the other merely flagged them. The owner then removed «Кошче» — "what's
 * deleted is deleted" — so the withdrawal erases the same rows. The original
 * reason is gone.
 *
 * The refusal stays, on two reasons that do not depend on it:
 *
 *   • ATOMICITY. A treatment is N tasks, one per block. The withdrawal takes
 *     the whole group by its handle; this route takes ONE block's share and
 *     leaves the rest — a half-treatment whose register prints some blocks
 *     and not others, which nothing downstream can describe.
 *   • THE AUDIT ROW. The withdrawal writes one event naming the treatment and
 *     the counts it took. This path writes a generic `ENTITY_DELETED` on a
 *     Task, and since the ruling made the audit log the ONLY surviving trace,
 *     the difference between those two rows is now the whole difference.
 *
 * Authorisation was never the gap either way: both paths are creator-or-admin
 * (#2175, #2187), so nobody reaches this who could not already delete the
 * treatment. What differs is the SHAPE of what they get.
 *
 * ## Why `treatmentGroupId` and not `type`
 *
 * Refusing every `FIELD_OPERATION` would be broader than the defect.
 * `createFieldOperation` has two callers: `POST /locations/{id}/operations`,
 * which plans an operation and leaves `treatmentGroupId` NULL, and
 * `recordDiaryTreatment`, which passes one. The column is nullable and indexed
 * (`@@index([tenantId, treatmentGroupId])`), and `field-operation.ts` describes
 * it as stamping "the task as one block's share of a treatment" — so it is the
 * exact discriminator, and a planned operation stays deletable here, which
 * matters because the withdrawal route keys on a group it does not have.
 *
 * ## 409 and not 403
 *
 * The caller is permitted; the ROUTE is wrong for this row. `codedConflict`
 * carries that, the way `TREATMENT_MIXED_AUTHORSHIP` next door does, and
 * `reference` names the field a client should use to build the right call.
 *
 * Not in `task.policies.ts` deliberately: that file is the authorization hub,
 * and this is not an authorization rule. Putting it there would file a routing
 * precondition among the permission checks.
 */
function assertTaskIsNotTreatmentShare(task: { treatmentGroupId: string | null }) {
    if (task.treatmentGroupId === null) return;
    throw codedConflict(
        'TASK_BELONGS_TO_TREATMENT',
        'This task is one block\'s share of a recorded treatment. Delete the whole '
            + 'treatment instead — removing one block would leave the rest of it '
            + 'behind, half recorded.',
        { reference: 'treatmentGroupId' },
    );
}

export async function deleteTask(ctx: RequestContext, taskId: string) {
    assertCanWriteTasks(ctx, 'edit');
    const result = await runInTenantContext(ctx, async (db) => {
        const existing = await WorkItemRepository.getById(db, ctx, taskId);
        if (!existing) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        // Creator-or-admin (#2187). Read off the STORED row, which `getById`
        // has already fetched — no extra query, and no way for a caller to
        // name its own authorship.
        assertCanDeleteTask(ctx, existing);
        // #2220. After the permission check, because "you may not" and "not
        // through this route" are different answers and the caller should get
        // the permission one first when both apply.
        assertTaskIsNotTreatmentShare(existing);
        // Work that is not on record any more used nothing: its product goes
        // back to the store with it.
        const uses = await lockUsesOfTasks(db, ctx, [taskId]);
        await flagTasksDeleted(db, ctx, [taskId]);
        await syncInputConsumption(db, ctx, uses, {
            reason: 'TASK_DELETED',
            subject: { entityType: 'Task', entityId: taskId },
        });
        await logEvent(db, ctx, {
            action: 'TASK_DELETED',
            entityType: 'Task',
            entityId: taskId,
            details: `Deleted task: ${existing.title}`,
            detailsJson: { category: 'entity_lifecycle', entityName: 'Task', operation: 'deleted', summary: 'TASK_DELETED' },
            metadata: { title: existing.title, type: existing.type },
        });
        return { id: taskId };
    }, STOCK_REVERSAL_TX);
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

/**
 * Flag the rows, written out rather than `db.task.delete`. `Task` is in
 * SOFT_DELETE_MODELS, and the extension answers a `delete` with an UPDATE on a
 * connection of its OWN: outside this transaction, so it would wait for ever on
 * the row this transaction has locked — and stay done if the transaction failed.
 */
async function flagTasksDeleted(db: PrismaTx, ctx: RequestContext, ids: string[]): Promise<void> {
    await db.task.updateMany({
        where: { id: { in: ids }, tenantId: ctx.tenantId, deletedAt: null },
        data: { deletedAt: new Date(), deletedByUserId: ctx.userId ?? null },
    });
}

/**
 * Bulk soft-delete tasks — the tasks table selection action-row. Mirrors
 * {@link deleteTask}: write-gated, soft-delete (Task ∈ SOFT_DELETE_MODELS),
 * tenant-scoped, one TASK_DELETED audit row per task. Idempotent.
 */
export async function bulkDeleteTask(
    ctx: RequestContext,
    taskIds: string[],
): Promise<{ deleted: number }> {
    assertCanWriteTasks(ctx, 'edit');
    const result = await runInTenantContext(ctx, async (db) => {
        const rows = await db.task.findMany({
            where: { id: { in: taskIds }, tenantId: ctx.tenantId },
            // `treatmentGroupId` for #2220's refusal. Selected here rather
            // than re-queried, same as `createdByUserId` for #2187.
            select: {
                id: true,
                title: true,
                type: true,
                createdByUserId: true,
                treatmentGroupId: true,
            },
        });
        if (rows.length === 0) return { deleted: 0 };

        // All-or-nothing (#2187). Asserted BEFORE the deleteMany, so a refusal
        // leaves every row intact rather than part of the selection gone.
        // Note it runs on the rows that EXIST: an id the tenant does not own
        // was already filtered out above and is not something to refuse over.
        assertCanDeleteTasks(ctx, rows);

        // #2220, all-or-nothing for the same reason #2187 is: a partial
        // success would leave the farmer reconciling which of their selected
        // rows went, and here the ones that went took register lines with
        // them. Asserted BEFORE the deleteMany.
        const shares = rows.filter((r) => r.treatmentGroupId !== null);
        if (shares.length > 0) {
            throw codedConflict(
                'TASK_BELONGS_TO_TREATMENT',
                'Some of the selected tasks are shares of recorded treatments, so none '
                    + 'were deleted. Delete those treatments whole instead.',
                { refused: shares.length, selected: rows.length },
                // WHICH shares, so a client can untick exactly them (#3063).
                // Its sibling refusal in `assertCanDeleteTasks` carries the
                // same key for the same reason — one spelling, because a
                // client handling two refusals should not need two parsers.
                // No `treatmentGroupId`: the remedy is "delete that treatment
                // whole", which the farmer reaches from the task, so the group
                // id would be an identifier with no screen behind it.
                { refusedTaskIds: shares.map((r) => r.id) },
            );
        }

        const ids = rows.map((r) => r.id);
        const uses = await lockUsesOfTasks(db, ctx, ids);
        await flagTasksDeleted(db, ctx, ids);
        await syncInputConsumption(db, ctx, uses, {
            reason: 'TASK_DELETED',
            subject: { entityType: 'Task', entityId: ids[0] },
        });

        for (const t of rows) {
            await logEvent(db, ctx, {
                action: 'TASK_DELETED',
                entityType: 'Task',
                entityId: t.id,
                details: `Deleted task: ${t.title} (bulk)`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'Task', operation: 'deleted', summary: 'TASK_DELETED' },
                metadata: { title: t.title, type: t.type },
            });
        }
        return { deleted: rows.length };
    }, STOCK_REVERSAL_TX);
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

// ─── Status ───

/**
 * Serialise concurrent drains of a queued status change for ONE task.
 *
 * `POST /tasks/:id/status` is queued by the offline outbox — an operator marks
 * a job done in a field — and on reconnect the SAME queued item is drained by
 * BOTH the in-page sender AND the service worker's background sync. journal.ts
 * documents that race and solves it exactly this way.
 *
 * Without serialisation both drains read the PRE-state under READ COMMITTED,
 * both pass the no-op transition gate, both write, and both `logEvent`: TWO
 * TASK_STATUS_CHANGED rows in a hash-chained compliance audit trail for ONE
 * operator action. The task row is not duplicated; the HISTORY is, which is
 * worse, because the history is what an auditor reads.
 *
 * With the lock the loser waits and re-reads the POST-state. It then hits the
 * ALREADY-APPLIED arm in `setTaskStatus` and returns 200 with the current task,
 * writing no second audit row. Exactly once, and the outbox removes the item as
 * a normal delivery.
 *
 * Until #923 that loser instead fell through to
 * `checkWorkItemTransition(RESOLVED, RESOLVED)` → no_op → 400, and the outbox
 * DROPPED it. Same exactly-once outcome, but it made one status code mean two
 * opposite things — "refused" and "already landed" — and #923 needs a terminal
 * 4xx to mean only the first, because it stops destroying such a write and
 * starts telling the operator about it. Telling an operator to re-enter a
 * compliance record that is already recorded is how that fix would have
 * manufactured duplicates.
 *
 * Transaction-scoped: released automatically on commit or rollback.
 *
 * Lives HERE rather than inline because tests/guardrails/audit-s8 slices a
 * fixed 2500-character window from `setTaskStatus` and requires the transition
 * gate inside it. That window is a proxy for "the gate fires before the write",
 * and it measures comment volume rather than ordering — so the explanation
 * sits outside the window and the call site stays one line. Worth fixing the
 * guard to assert the ORDER directly; not in this PR.
 */
async function lockTaskStatusRow(db: PrismaTx, ctx: RequestContext, taskId: string) {
    await db.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ctx.tenantId}:task-status:${taskId}`}))`;
}

/**
 * Is this call a REPLAY of a status change that already landed?
 *
 * A prerequisite for #923, not a convenience. Such a replay used to fall
 * through to `checkWorkItemTransition(RESOLVED, RESOLVED)` → no_op → 400, and
 * the outbox DROPPED the item — the exactly-once mechanism `lockTaskStatusRow`
 * describes above. It works, but it makes one status code mean two opposite
 * things: "the server refused your write" and "your write already landed".
 * #923 stops a terminal 4xx destroying a queued write and starts telling the
 * operator about it, so the 400 has to stop meaning success FIRST — otherwise
 * an operator is invited to re-enter a compliance record that already exists.
 *
 * Mirrors `markOperationParcel` (field-operation.ts, #913): the intent is
 * satisfied, so the caller returns current state and writes NO second audit
 * row and no notification. If somebody ELSE set the same
 * status the operator's intent is still satisfied, and that change has its own
 * audit row — so this is right in that case too.
 *
 * Gated on the resolution as well. A same-status call carrying DIFFERENT text
 * is not a replay; it 400s, and short-circuiting it would turn a visible error
 * into a silent no-op that discards what the operator typed. A real replay
 * carries the same body, so it still short-circuits.
 *
 * Lives HERE rather than inline for the same reason `lockTaskStatusRow` does:
 * `tests/guardrails/audit-s8-task-remediation.test.ts` slices a fixed
 * 2500-character window from the start of that function and requires the
 * transition gate inside it. The window measures COMMENT VOLUME rather than
 * ordering, so an explanation written inline pushes the gate out of range and
 * reds a guard about something else entirely. It did exactly that once here.
 *
 * And do NOT write the guard's anchor text in a comment: it locates the
 * window with `indexOf`, so naming the function's declaration in prose ABOVE
 * it moves the window onto the comment. That cost a second red on this PR
 * after the first was already fixed.
 */
function isAlreadyApplied(
    existing: { status: string; resolution?: string | null },
    status: string,
    resolution?: string | null,
): boolean {
    const resolutionUnchanged =
        resolution === undefined || resolution === null || resolution === existing.resolution;
    return existing.status === status && resolutionUnchanged;
}

export async function setTaskStatus(ctx: RequestContext, taskId: string, status: string, resolution?: string | null) {
    // `resolution` is an ENCRYPTED_FIELDS column. Sanitise BEFORE the
    // terminal-status emptiness gate below, so a resolution consisting only
    // of markup fails "a resolution is required" rather than being stored as
    // a satisfying non-empty string that renders as nothing.
    if (resolution !== undefined && resolution !== null) {
        resolution = sanitizePlainText(resolution);
    }
    const result = await runInTenantContext(ctx, async (db) => {
        await lockTaskStatusRow(db, ctx, taskId);

        // Pre-fetch once so we can both validate and capture `fromStatus`,
        // which the audit row's `detailsJson` records.
        const existing = await WorkItemRepository.getById(db, ctx, taskId);
        if (!existing) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');

        // Authorization. Task-write permission is the general gate, BUT an
        // operator ASSIGNED to a task may change its status without general
        // write — a restricted MECHANISATOR (or any low-privilege assignee)
        // must be able to complete their own farm tasks. This mirrors the
        // assignee self-serve rule already applied to FIELD_OPERATION parcel
        // marking in `markOperationParcel`.
        const isAssignee = !!ctx.userId && existing.assigneeUserId === ctx.userId;
        if (!isAssignee) {
            await assertOperatorMayOpenTask(ctx, taskId, db);
            assertCanWriteTasks(ctx, 'edit');
        }

        const fromStatus = existing.status;

        // A replay of a write that already landed — see isAlreadyApplied.
        // Re-read BARE so the replay answers in the same shape as the write;
        // `existing` came from getById and carries every relation.
        if (isAlreadyApplied(existing, status, resolution)) {
            return WorkItemRepository.findBareById(db, ctx, taskId);
        }

        // Audit Coherence S8 (2026-05-24) — state-machine gate runs
        // BEFORE the type-relevance check. Catches no-op + illegal
        // shapes (e.g. CLOSED → OPEN re-open, CANCELED → IN_PROGRESS,
        // OPEN → CLOSED skipping RESOLVED) so the only paths that
        // reach the repository write are documented transitions.
        const transitionErr = checkWorkItemTransition(fromStatus, status);
        if (transitionErr) {
            throw codedBadRequest(
                transitionErrorCode(transitionErr),
                formatTransitionError(transitionErr),
                transitionErrorParams(transitionErr),
            );
        }

        // Audit Coherence S8 — every terminal write requires a non-
        // empty `resolution` text. The auditor reads it from the
        // audit-log row + the task body; "closed without why" was
        // a recurring SOC 2 review finding.
        if (isTerminalStatus(status)) {
            const trimmed = (resolution ?? '').trim();
            if (!trimmed) {
                throw badRequest(
                    `A resolution is required when moving a task to ${status}.`,
                );
            }
            resolution = trimmed;
        }

        const task = await WorkItemRepository.setStatus(db, ctx, taskId, status, resolution);
        if (!task) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        await logEvent(db, ctx, {
            action: 'TASK_STATUS_CHANGED',
            entityType: 'Task',
            entityId: taskId,
            details: `Status changed to ${status}`,
            // Audit Coherence S8 — write the REAL fromStatus + toStatus.
            // Pre-S8 these were hardcoded to (null, 'TASK_STATUS_CHANGED')
            // which left the audit row useless for "did this row pass
            // through TRIAGED?" queries that auditors regularly run.
            detailsJson: {
                category: 'status_change',
                entityName: 'Task',
                fromStatus,
                toStatus: status,
            },
            // `Task.resolution` holds the text, encrypted.
            metadata: { status, hasResolution: Boolean(resolution) },
        });
        return task;
    });
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

// ─── Assign ───

export async function assignTask(ctx: RequestContext, taskId: string, assigneeUserId: string | null) {
    assertCanWriteTasks(ctx, 'assign');
    const result = await runInTenantContext(ctx, async (db) => {
        await assertActiveMembers(db, ctx, assigneeUserId);
        const task = await WorkItemRepository.assign(db, ctx, taskId, assigneeUserId);
        if (!task) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        await logEvent(db, ctx, {
            action: 'TASK_ASSIGNED',
            entityType: 'Task',
            entityId: taskId,
            details: assigneeUserId ? `Assigned to ${assigneeUserId}` : 'Unassigned',
            detailsJson: { category: 'custom', event: 'task_assigned' },
            metadata: { assigneeUserId },
        });

        // Enqueue email to new assignee
        if (assigneeUserId) {
            await enqueueTaskAssignedNotification(db, ctx, taskId, task.title, task.key, task.type, assigneeUserId);
        }
        return task;
    });
    // In-app TASK_DUE notification for the new assignee if the task
    // is due within a reminder window — after the commit.
    await emitTaskDueNotification(ctx, result);
    // PR-A 2026-05-27 — in-app TASK_ASSIGNED bell notification.
    // Mirrors the email path that's already wired in
    // `enqueueTaskAssignedNotification` above; this one routes the
    // alert to the notification bell so the assignee sees it
    // without waiting for the daily digest.
    if (result.assigneeUserId) {
        await emitTaskAssignedNotification(ctx, result);
    }
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

/** Look up assignee email and enqueue TASK_ASSIGNED notification */
async function enqueueTaskAssignedNotification(
    db: PrismaTx,
    ctx: RequestContext,
    taskId: string,
    taskTitle: string,
    taskKey: string | null | undefined,
    taskType: string,
    assigneeUserId: string,
): Promise<void> {
    // Assigning work to YOURSELF notifies nobody (#1755).
    //
    // A farm is mostly one or two people, so the owner creating their own work
    // is the normal case rather than an edge one — which made this the default
    // experience for a single-operator farm, and most of them are. The mail
    // named the recipient as both assignee and assigner.
    //
    // The worse cost is to the channel: `TASK_ASSIGNED` exists so an operator
    // learns about work they did NOT know about. A copy for work they just
    // typed trains people to ignore the ones that matter.
    //
    // Nothing is lost from the record. `assignTask` writes a `TASK_ASSIGNED`
    // audit entry through `logEvent` INSIDE the transaction, with
    // `metadata.assigneeUserId`, unconditionally — so who assigned what to
    // whom survives this guard. What the guard drops is the separate record
    // that a NOTIFICATION was sent, and for a self-assignment "was the
    // assignee told?" has an answer nobody needs a row for: they did it.
    //
    // Guarded HERE rather than at the two call sites, so a third one inherits
    // it. #1740's diary-treatment path carries its own narrow suppression for
    // the same reason and can drop it now.
    if (assigneeUserId === ctx.userId) return;

    try {
        const assignee = await db.user.findUnique({
            where: { id: assigneeUserId },
            // `uiLanguage` so the email is written in the ASSIGNEE's language
            // rather than the assigner's (#694). One more column on a query
            // this path already makes — no extra round trip.
            select: { email: true, name: true, uiLanguage: true },
        });
        if (!assignee?.email) return;

        const assigner = await db.user.findUnique({
            where: { id: ctx.userId },
            select: { name: true, email: true },
        });

        await enqueueEmail(db, {
            tenantId: ctx.tenantId,
            type: 'TASK_ASSIGNED',
            toEmail: assignee.email,
            locale: resolveRecipientLocale(assignee.uiLanguage),
            entityId: taskId,
            requestId: ctx.requestId,
            payload: {
                taskTitle,
                taskKey,
                taskType,
                assigneeName: assignee.name || assignee.email,
                // Who assigned it — name, or email as a fallback so the
                // "assigned by …" line always shows.
                assignerName: assigner?.name || assigner?.email || undefined,
                tenantSlug: ctx.tenantSlug || '',
            },
        });
    } catch (err) {
        // Fire-and-forget — never break the task operation
        logger.warn('failed to enqueue task assignment email', { component: 'notifications' });
    }
}

/**
 * Fire the in-app `TASK_DUE` notification the moment a task is
 * created / rescheduled / assigned, so a near-term deadline reaches
 * the notification bell immediately — instead of waiting on the
 * daily 08:00 `task-due-notification` cron (which also depends on
 * the scheduler having registered the repeatable).
 *
 * Runs AFTER the task's own transaction has committed, in its own
 * short `runInTenantContext` transaction. It must NOT share the
 * caller's transaction:
 *   - A notification write must never roll back the task write — the
 *     task is the user's intent; the notification is a side effect.
 *   - `createTaskDueNotification` is idempotent via `ON CONFLICT DO
 *     NOTHING` (it shares the cron's `dedupeKey`), but isolating it
 *     in its own transaction also keeps any genuine DB error off the
 *     task transaction entirely.
 * Fully fire-and-forget — any failure is logged and swallowed.
 */
async function emitTaskDueNotification(
    ctx: RequestContext,
    task: {
        id: string;
        tenantId: string;
        title: string;
        key: string | null;
        dueAt: Date | null;
        assigneeUserId: string | null;
    },
): Promise<void> {
    if (!task.assigneeUserId || !task.dueAt || !ctx.tenantSlug) return;
    // Hoist the narrowed values — the closure below would otherwise
    // see the wider nullable property types.
    const tenantSlug = ctx.tenantSlug;
    const assigneeUserId = task.assigneeUserId;
    const dueAt = task.dueAt;
    try {
        await runInTenantContext(ctx, async (db) => {
            // The ASSIGNEE's language — this row is rendered once, here. The
            // daily cron sibling resolves the same thing in one batched query;
            // this path handles a single task, so a lookup is the right shape.
            // Read through the membership, because rescheduling a task whose
            // assignee has left the farm must not tell them about it.
            const assignee = await findActiveRecipient(db, task.tenantId, assigneeUserId);
            if (!assignee) return null;
            return createTaskDueNotification(
                db,
                {
                    id: task.id,
                    tenantId: task.tenantId,
                    tenantSlug,
                    title: task.title,
                    key: task.key,
                    dueAt,
                    assigneeUserId,
                    locale: resolveRecipientLocale(assignee.uiLanguage),
                },
                new Date(),
                // Classify in the same zone as the daily cron so the
                // event-driven and steady-state paths agree on the
                // window + dedupeKey for a task due near local midnight.
                env.NOTIFICATIONS_TZ,
            );
        });
    } catch (err) {
        logger.warn('failed to create task-due notification', {
            component: 'notifications',
            taskId: task.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * PR-A 2026-05-27 — in-app `TASK_ASSIGNED` bell notification.
 *
 * Pre-PR-A only the email path fired (`enqueueTaskAssignedNotification`
 * → `NotificationOutbox`), so the assignee saw the alert in their
 * inbox but never on the notification bell. This sibling routes the
 * same trigger into the `Notification` table.
 *
 * Same fire-and-forget posture as `emitTaskDueNotification`:
 *   - Runs AFTER the task transaction commits.
 *   - Its own short `runInTenantContext` — a notification write
 *     must never roll back the task.
 *   - `createAssignmentNotification` is idempotent via the
 *     `(tenantId, TASK_ASSIGNED, taskId, userId, date)` dedupeKey
 *     so a rapid sequence of assign-toggles within one day
 *     collapses to a single bell entry.
 */
async function emitTaskAssignedNotification(
    ctx: RequestContext,
    task: {
        id: string;
        tenantId: string;
        title: string;
        key: string | null;
        assigneeUserId: string | null;
    },
): Promise<void> {
    if (!task.assigneeUserId || !ctx.tenantSlug) return;
    // Self-assignment rings nobody's bell either (#1755). Same reasoning as
    // the email sibling, and the bell is the sharper case: it appears on the
    // screen the person is already looking at, one action after they caused
    // it. The dedupe key below would not have helped — a self-assignment is
    // not a duplicate of anything, it is a notification nobody needed.
    if (task.assigneeUserId === ctx.userId) return;
    const tenantSlug = ctx.tenantSlug;
    const assigneeUserId = task.assigneeUserId;
    try {
        const outcome = await runInTenantContext(ctx, async (db) => {
            // The ASSIGNEE's language, not the assigner's — the bell row and
            // the push below are rendered once, here. Same lookup the
            // TASK_ASSIGNED email already makes a few hundred lines up.
            const assignee = await db.user.findUnique({
                where: { id: assigneeUserId },
                select: { uiLanguage: true },
            });
            return createAssignmentNotification(db, 'TASK_ASSIGNED', {
                tenantId: task.tenantId,
                assigneeUserId,
                entityId: task.id,
                entityLabel: task.title,
                entityKey: task.key,
                tenantSlug,
                locale: resolveRecipientLocale(assignee?.uiLanguage),
            });
        });
        // ── push leaves on a QUEUE, not on this request — P7.4 (#1993) ──
        //
        // This awaited both transports until now: `sendWebPushToUser` then
        // `sendApnsToUser`, each fanning out to every device the assignee
        // holds. Both are HTTP calls to third parties, so the person doing the
        // assigning paid for the latency of the person being assigned to, and
        // an Apple outage presented as a slow "Assign" button.
        //
        // Nothing transactional changes: this whole function already runs
        // after the task's transaction has committed and swallows its own
        // failures. What changes is who waits.
        //
        // ONE job carrying BOTH transports rather than two jobs. A person may
        // hold a phone and a browser and the assignment should reach whichever
        // they are looking at, which is a property of the delivery rather than
        // of either transport — and `runPushSend` throws only when NEITHER
        // reached a device and the failure was retryable, so a retry cannot
        // re-send the one that already arrived.
        //
        // That became true with #2171. Before it, neither transport could
        // report a failure to `runPushSend` at all, so the throw was
        // unreachable: a retry could not re-send the one that arrived because
        // there was never a retry.
        //
        // `collapseKey` is the Web Push `tag` AND the APNs `apns-collapse-id`,
        // so a second assignment notification for one task replaces the first
        // on either surface instead of stacking.
        //
        // `linkUrl` is passed unchanged: it is root-relative everywhere it is
        // built (`/t/{slug}/farm-tasks/{id}` and friends), which is the rule
        // agrent-ios asked for — the server owns the shape, so correcting it
        // never needs a client release.
        //
        // Still a no-op when neither transport is configured: each
        // `isXConfigured()` gate lives inside its own sender, so an
        // unconfigured deployment enqueues a job that returns having attempted
        // two transports and delivered two no-ops.
        if (outcome.status === 'created' && outcome.notification) {
            await enqueue('push-send', {
                tenantId: task.tenantId,
                recipientUserId: assigneeUserId,
                title: outcome.notification.title,
                // `pushBody`, never `message` — #1999. `message` carries the
                // farmer's own task title, and an APNs alert body is readable
                // by Apple.
                body: outcome.notification.pushBody,
                link: outcome.notification.linkUrl,
                collapseKey: `task-${task.id}`,
            });
        }
    } catch (err) {
        logger.warn('failed to create task-assigned notification', {
            component: 'notifications',
            taskId: task.id,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

/**
 * ONE bell row and ONE push for a bulk assignment — #2103.
 *
 * `bulkAssignTasks` wrote a `TASK_ASSIGNED` audit row per task and returned,
 * so being assigned twenty tasks at once was silent while being assigned one
 * was not. The owner's ruling was a summary rather than N notifications: see
 * `notifications/bulk-task-summary.ts` for why, and for the measurement that
 * makes N-per-action the worse option.
 *
 * Same fire-and-forget posture as `emitTaskAssignedNotification` — its own
 * short `runInTenantContext`, errors swallowed and logged. A notification must
 * never roll back a task.
 *
 * Two refusals, both inherited from the single-task path:
 *   - **An unassign tells nobody.** There is no recipient.
 *   - **Self-assignment rings nobody's bell** (#1755). It appears on the
 *     screen the person is already looking at, one action after they caused it.
 */
async function emitBulkAssignedNotification(
    ctx: RequestContext,
    taskIds: string[],
    assigneeUserId: string | null,
): Promise<void> {
    if (!assigneeUserId || !ctx.tenantSlug || taskIds.length === 0) return;
    if (assigneeUserId === ctx.userId) return;
    await emitBulkSummary(ctx, 'assigned', assigneeUserId, taskIds);
}

/**
 * ONE bell row per AFFECTED ASSIGNEE for a bulk reschedule — #2103.
 *
 * Different from the assignment case in one way that matters: a bulk
 * reschedule has no single recipient. Twenty tasks can belong to five people,
 * so the rows are grouped by assignee and each person is told about their own
 * tasks only — telling everyone about all twenty would leak who else is
 * working on what, and would also be wrong.
 *
 * Unassigned tasks have nobody to tell, and the actor's own tasks are skipped
 * for the same reason as above.
 */
async function emitBulkRescheduledNotification(
    ctx: RequestContext,
    affected: Array<{ id: string; assigneeUserId: string | null }>,
): Promise<void> {
    if (!ctx.tenantSlug || affected.length === 0) return;

    const byAssignee = new Map<string, string[]>();
    for (const row of affected) {
        if (!row.assigneeUserId || row.assigneeUserId === ctx.userId) continue;
        const ids = byAssignee.get(row.assigneeUserId) ?? [];
        ids.push(row.id);
        byAssignee.set(row.assigneeUserId, ids);
    }

    for (const [recipientUserId, ids] of byAssignee) {
        // guardrail-allow: n+1 — one summary per recipient is the shape, and
        // the recipient count is bounded by the people in one farm. Each
        // iteration is its own short transaction on purpose: one failing
        // recipient must not cost the others their notification.
        await emitBulkSummary(ctx, 'rescheduled', recipientUserId, ids);
    }
}

/**
 * The half the two bulk emits share: locale, row, push.
 *
 * The push carries the summary's own title and body rather than a task's, so
 * the owner's "keep the text in the payload" ruling costs no more here than a
 * count — a bulk summary names no task.
 *
 * `collapseKey` is the batch's dedupe identity, so a retry replaces its own
 * earlier push on both surfaces instead of stacking.
 */
async function emitBulkSummary(
    ctx: RequestContext,
    kind: BulkTaskSummaryKind,
    recipientUserId: string,
    taskIds: string[],
): Promise<void> {
    const tenantSlug = ctx.tenantSlug;
    if (!tenantSlug || !ctx.tenantId) return;
    const tenantId = ctx.tenantId;
    try {
        const outcome = await runInTenantContext(ctx, async (db) => {
            // A rescheduled task may still name somebody who left the farm.
            const user = await findActiveRecipient(db, tenantId, recipientUserId);
            if (!user) return null;
            return createBulkTaskSummaryNotification(db, kind, {
                tenantId,
                tenantSlug,
                recipientUserId,
                taskIds,
                locale: resolveRecipientLocale(user.uiLanguage),
            });
        });

        if (outcome?.status === 'created' && outcome.notification) {
            await enqueue('push-send', {
                tenantId,
                recipientUserId,
                title: outcome.notification.title,
                // `pushBody`, never `message` — #1999. `message` carries the
                // farmer's own task title, and an APNs alert body is readable
                // by Apple.
                body: outcome.notification.pushBody,
                link: outcome.notification.linkUrl,
                collapseKey: `bulk-${kind}-${outcome.notification.id}`,
            });
        }
    } catch (err) {
        logger.warn('failed to create bulk task summary notification', {
            component: 'notifications',
            kind,
            tasks: taskIds.length,
            error: err instanceof Error ? err.message : String(err),
        });
    }
}

// ─── Links ───

export async function listTaskLinks(ctx: RequestContext, taskId: string) {
    await assertMayReadTask(ctx, taskId);
    return runInTenantContext(ctx, (db) => TaskLinkRepository.listByTask(db, ctx, taskId));
}

/**
 * The deduplicated parcel ids a task touches — the ONE definition of "this
 * task's parcels".
 *
 * Exported and shared on purpose. `listTaskParcels` answers
 * `GET /tasks/{taskId}/parcels` with it, and `createParcelWeedObservation`'s
 * task-scoped authorization decides with it, so **the parcels a restricted
 * assignee can SEE are exactly the ones they can POST against**. Two copies of
 * this union would drift the moment a third source of task parcels appeared,
 * and the drift would show up as a 400 on a parcel the map had just drawn.
 *
 * Reads the operation lines UNCONDITIONALLY rather than gating on
 * `task.type === FIELD_OPERATION`: only a field operation has OperationParcel
 * rows by construction, so for every other type this is an indexed read
 * returning nothing — and the branch it replaces would silently exclude a
 * future task type that gains lines.
 *
 * Deduplication is load-bearing, not tidiness. `OperationParcel` rows are per
 * (parcel, product), so a spray job with two products over three parcels
 * arrives as six ids covering three; and a parcel can be BOTH linked and on a
 * line, so the union is where a duplicate appears even if each source were
 * distinct.
 */
export async function taskParcelIds(
    db: PrismaTx,
    ctx: RequestContext,
    taskId: string,
): Promise<string[]> {
    const linkedIds = await TaskLinkRepository.listParcelIdsByTask(db, ctx, taskId);
    const lineIds = await ParcelRepository.listOperationParcelIdsForTask(db, ctx, taskId);
    return [...new Set([...linkedIds, ...lineIds])];
}

/**
 * Caps for a parcel's task history (#2463).
 *
 * Three numbers because they bound three different things, and collapsing
 * them would make one of the three wrong:
 *
 * `LINK_IDS` bounds ROWS that are already one-per-(task, parcel) by the
 * unique constraint, so it is a task count.
 *
 * `LINE_IDS` bounds rows that multiply tasks BY products per line, so the
 * same number of jobs produces several times the rows — it has to be looser
 * or a parcel with multi-product sprays would truncate long before one with
 * single-product ones, for no reason a farmer could see.
 *
 * `PAGE` bounds what is RENDERED, and is the only one a client observes. The
 * other two exist so an unbounded id read cannot be issued; this one exists
 * because a decade of field work on one parcel is not a screen.
 */
const PARCEL_TASKS_LINK_IDS = 2_000;
const PARCEL_TASKS_LINE_IDS = 5_000;
const PARCEL_TASKS_PAGE = 200;

/**
 * The INVERSE of {@link taskParcelIds}: every task that touches one parcel.
 *
 * **This is one function for the same reason its mirror is.** That docblock
 * says two copies of the union "would drift the moment a third source of task
 * parcels appeared, and the drift would show up as a 400 on a parcel the map
 * had just drawn". The same is true in this direction with a worse symptom: a
 * task would appear on the parcel and the parcel not on the task, or the
 * reverse, and neither screen would be wrong on its own evidence. So the two
 * directions must name the same two sources, and they do — side by side, in
 * one file, where a third source has to be added to both or neither.
 *
 * Reads the operation lines UNCONDITIONALLY rather than filtering on
 * `type === FIELD_OPERATION`, matching the mirror: only a field operation has
 * `OperationParcel` rows by construction, so for every other type this is an
 * indexed read returning nothing — and a type filter would silently exclude a
 * future task type that gains lines.
 *
 * **Why `GET /tasks?linkedEntityType=PARCEL` is not enough**, which is the
 * whole reason this exists: a field operation reaches its parcels through its
 * lines, NOT through a `PARCEL` task link. So that filter answers with the
 * scouting and the hand-made tasks and silently omits every planned spray and
 * fertilising — the majority of what a farmer did to the field, missing with
 * no indication that anything was left out.
 *
 * Deduplication is load-bearing, not tidiness: `OperationParcel` rows are per
 * (task, parcel, product), so one job spraying two products on this parcel
 * arrives twice; and a task can be BOTH linked and on a line, so the union is
 * where a duplicate appears even if each source were distinct.
 *
 * `truncated` reports either id read hitting its cap. An id list silently
 * serving a prefix would make a partial history indistinguishable from a
 * complete one — the same reason the calendar sync refuses to delete on a
 * truncated read.
 */
export async function parcelTaskIds(
    db: PrismaTx,
    ctx: RequestContext,
    parcelId: string,
): Promise<{ ids: string[]; truncated: boolean }> {
    const linkedIds = await TaskLinkRepository.listTaskIdsByParcel(
        db, ctx, parcelId, PARCEL_TASKS_LINK_IDS,
    );
    const lineIds = await ParcelRepository.listOperationTaskIdsForParcel(
        db, ctx, parcelId, PARCEL_TASKS_LINE_IDS,
    );
    return {
        ids: [...new Set([...linkedIds, ...lineIds])],
        truncated:
            linkedIds.length >= PARCEL_TASKS_LINK_IDS || lineIds.length >= PARCEL_TASKS_LINE_IDS,
    };
}

/** What a parcel's history shows, per row (#2474). */
export interface ParcelCommentRow {
    /**
     * Stable across refreshes, so a client can key a list on it. A comment's
     * own id for `COMMENT`; `resolution:<taskId>` for `RESOLUTION`, which has
     * no row of its own to borrow an id from.
     */
    id: string;
    /**
     * The task this belongs to, or NULL for a `PARCEL` note — which is about
     * the field itself and has no task. Nullable since #2474+parcel notes; a
     * client switching on `kind` never reads it for that kind.
     */
    taskId: string | null;
    /**
     * NULLABLE, because `Task.key` is. Not coerced to a placeholder: a client
     * showing "—" where there is no key is honest, and inventing one would
     * make an absent key indistinguishable from a real one.
     */
    taskKey: string | null;
    taskTitle: string | null;
    /**
     * `COMMENT` is a task comment; `RESOLUTION` is the note left when the task
     * was closed (`Task.resolution`).
     */
    kind: 'COMMENT' | 'RESOLUTION' | 'PARCEL';
    body: string;
    /**
     * ONE field for both kinds, so a client sorts and renders one key: the
     * comment's own time, or the task's close time for a resolution. Agreed
     * with agrent-ios rather than sending two optional times and making the
     * client choose.
     */
    createdAt: string;
    /**
     * Null on a `RESOLUTION`, and that is a statement about the data rather
     * than an omission: `Task.resolution` is a column with no author, so
     * naming anyone — the assignee, the last status-changer — would attribute
     * the note to somebody the row does not identify.
     */
    createdByUserId: string | null;
    createdBy: { id: string; name: string | null; email: string } | null;
}

/** What one parcel's history page holds, matching `listTasksForParcel`. */
const PARCEL_COMMENTS_PAGE = 200;
const PARCEL_COMMENT_ROWS = 1_000;

/**
 * A parcel's comments and closing notes, newest first (#2474, agrent-ios).
 *
 * The history under «Карта» → a parcel, for a MECHANISATOR whose whole app
 * is one screen. One read per parcel rather than one per task: a sprayer on
 * rural LTE opening a field with a season of work on it would otherwise make
 * dozens of requests.
 *
 * ## Over the same task set as `listTasksForParcel`
 *
 * Both call `parcelTaskIds`, so the history and the task list on the same
 * screen cannot disagree about which tasks touched the parcel. That is the
 * reason this lives beside it rather than in a file of its own.
 *
 * ## Two sources, one list
 *
 * A task comment is a row in `TaskComment`; a closing note is a COLUMN on the
 * task. They are merged here rather than returned as two arrays because the
 * screen is one chronological history, and a client assembling it from two
 * lists would have to re-derive the ordering this already knows.
 *
 * Both `TaskComment.body` and `Task.resolution` are ENCRYPTED at rest and
 * arrive decrypted through the Prisma extension. That is why neither read can
 * be a raw anti-join over the task set, and why the row carries the body
 * rather than a pointer to fetch it with.
 *
 * ## `truncated` has the same two causes as the task list
 *
 * The upstream id read can cap, and this page can cap. Either means the
 * history shown is a prefix, and a client that inferred completeness from the
 * row count would be wrong in both cases.
 */
export async function listParcelComments(
    ctx: RequestContext,
    parcelId: string,
): Promise<{ rows: ParcelCommentRow[]; truncated: boolean }> {
    assertCanReadTasks(ctx);
    return runInTenantContext(ctx, async (db) => {
        // The 404 belongs to the PARCEL, exactly as in `listTasksForParcel`: a
        // parcel with nothing recorded answers an empty list, and conflating
        // the two would make an untouched field indistinguishable from a typo.
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');

        const { ids, truncated: idsTruncated } = await parcelTaskIds(db, ctx, parcelId);

        const [comments, resolutions, notes] = await Promise.all([
            TaskCommentRepository.listByTasks(db, ctx, ids, PARCEL_COMMENT_ROWS),
            WorkItemRepository.listResolutionsByIds(db, ctx, ids, PARCEL_COMMENT_ROWS),
            // The third source (owner ruling 2026-11-06): notes about the
            // PARCEL, tied to no task. Read on `db` with the others so the
            // encrypted `body` decrypts under the farm's DEK — a privileged
            // read would hand back a `v2:` envelope with no error (#2723).
            //
            // NOT filtered by the task set: that is the whole point of these.
            // A parcel with no tasks at all still has its notes, which is why
            // this read takes `parcelId` and not `ids`.
            db.parcelComment.findMany({
                // `deletedAt: null` is named EXPLICITLY. `ParcelComment` is not
                // in `SOFT_DELETE_TARGETS`, so no extension injects it, and the
                // partial index is on exactly this predicate.
                where: { tenantId: ctx.tenantId, parcelId, deletedAt: null },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: PARCEL_COMMENT_ROWS,
                select: {
                    id: true, body: true, createdAt: true, createdByUserId: true,
                    createdBy: { select: { id: true, name: true, email: true } },
                },
            }),
        ]);

        const rows: ParcelCommentRow[] = [
            ...comments.map((c) => ({
                id: c.id,
                taskId: c.taskId,
                taskKey: c.task.key,
                taskTitle: c.task.title,
                kind: 'COMMENT' as const,
                body: c.body,
                createdAt: c.createdAt.toISOString(),
                createdByUserId: c.createdByUserId,
                createdBy: c.createdBy
                    ? { id: c.createdBy.id, name: c.createdBy.name, email: c.createdBy.email }
                    : null,
            })),
            ...notes.map((n) => ({
                id: n.id,
                // No task, and that is the kind's meaning rather than missing
                // data — so null, not an empty string. An empty string would
                // sort and render as a task whose key nobody set.
                taskId: null,
                taskKey: null,
                taskTitle: null,
                kind: 'PARCEL' as const,
                body: n.body,
                createdAt: n.createdAt.toISOString(),
                createdByUserId: n.createdByUserId,
                createdBy: n.createdBy
                    ? { id: n.createdBy.id, name: n.createdBy.name, email: n.createdBy.email }
                    : null,
            })),
            ...resolutions.map((t) => ({
                id: `resolution:${t.id}`,
                taskId: t.id,
                taskKey: t.key,
                taskTitle: t.title,
                kind: 'RESOLUTION' as const,
                // Non-null by the repository's `resolution: { not: null }`
                // filter; the cast records that rather than inventing a
                // fallback string for a row that cannot occur.
                body: t.resolution as string,
                // `completedAt` is the close time and is what the history
                // means. It can be null on a task carrying a resolution
                // without a terminal status, so `updatedAt` stands in rather
                // than the row being dropped — a closing note with an
                // approximate time is worth more than a missing one.
                createdAt: (t.completedAt ?? t.updatedAt).toISOString(),
                createdByUserId: null,
                createdBy: null,
            })),
        ];

        // Newest first, with `id` as the tie-break so the order is TOTAL: a
        // treatment can close several tasks in the same millisecond, and the
        // slice below would otherwise drop a different row per request.
        rows.sort((a, b) =>
            a.createdAt === b.createdAt
                ? b.id.localeCompare(a.id)
                : b.createdAt.localeCompare(a.createdAt),
        );

        return {
            rows: rows.slice(0, PARCEL_COMMENTS_PAGE),
            // The third source can cap too, and a client inferring completeness
            // from the row count would be wrong for the same reason as the
            // other two.
            truncated:
                idsTruncated
                || notes.length >= PARCEL_COMMENT_ROWS
                || rows.length > PARCEL_COMMENTS_PAGE,
        };
    });
}

/**
 * Caps for the batched parcel lookup behind a queue's map badges (#2474).
 *
 * Derived rather than picked. The queue is capped at 200 tasks. A link row is
 * one per (task, parcel), so 5,000 allows 25 parcels on every one of the 200 —
 * already beyond any real farm task. A line ROW multiplies by product as well,
 * so 20,000 allows 25 parcels x 4 products on every row.
 *
 * What a cap costs here is a map badge that UNDER-COUNTS, not a task that
 * disappears: the task is still in the list below the map either way. That is
 * why this does not report truncation the way `listTasksForParcel` does —
 * there an absence was indistinguishable from a complete history; here the
 * authoritative list is on the same screen.
 */
const QUEUE_LINK_PAIRS = 5_000;
const QUEUE_LINE_ROWS = 20_000;

/**
 * Attach each row's parcel ids, for the per-parcel counts on a MECHANISATOR's
 * map (#2474, agrent-ios).
 *
 * ## Why a decorator AFTER the cache, not a field in `taskListSelect`
 *
 * Two reasons, and the second decides it:
 *
 *  1. `parcelIds` is a RELATION aggregate over two tables, not a column, so it
 *     cannot be a `select` key without an `include` on each.
 *  2. It would be WRONG in the cache. Adding a parcel to an existing field
 *     operation writes an `OperationParcel` row and no `Task` row, so a
 *     task-keyed cache version would not bump and stale ids would be served
 *     for the rest of the TTL. Same argument that keeps `listTasksForParcel`
 *     uncached, and the same shape as #2406 — except the staleness here would
 *     be silent rather than an omitted flag.
 *
 * So it sits where `withMayDelete` sits: after the cache read, on the way out.
 * That function's reason differs (a per-CALLER value must not be shared) but
 * the placement is the same, and following the precedent beats inventing a
 * third pattern.
 *
 * ## Batched, because the alternative is 200 round trips
 *
 * Two reads for the whole queue regardless of length, both on
 * `@@index([tenantId, taskId])`. The per-task shape this replaces is what the
 * phone does today — one `/tasks/{id}/parcels` per row on rural LTE — and a
 * loop here would also trip `query-shape-guardrails`' D1 layer.
 *
 * Deduplicated per task: `OperationParcel` is unique per (task, parcel,
 * product), so a two-product spray yields the same pair twice, and a parcel
 * can be both linked and on a line.
 */
export async function attachParcelIds<T extends { id: string }>(
    ctx: RequestContext,
    rows: T[],
): Promise<Array<T & { parcelIds: string[] }>> {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const byTask = new Map<string, Set<string>>();

    await runInTenantContext(ctx, async (db) => {
        const [links, lines] = await Promise.all([
            TaskLinkRepository.listParcelIdsByTasks(db, ctx, ids, QUEUE_LINK_PAIRS),
            ParcelRepository.listOperationParcelIdsForTasks(db, ctx, ids, QUEUE_LINE_ROWS),
        ]);
        for (const { taskId, parcelId } of [...links, ...lines]) {
            const set = byTask.get(taskId) ?? new Set<string>();
            set.add(parcelId);
            byTask.set(taskId, set);
        }
    });

    // A task with no parcels gets `[]`, never a missing key: the phone counts
    // by iterating these arrays, and an absent field would have to be told
    // apart from an empty one at every call site.
    return rows.map((r) => ({ ...r, parcelIds: [...(byTask.get(r.id) ?? [])] }));
}

/**
 * Every task that touches one parcel, newest first — what «Карта» → a parcel
 * shows beneath its risk (#2463, agrent-ios).
 *
 * ## Deliberately NOT cached, unlike `listTasks`
 *
 * `listTasks` goes through `cachedListRead` with a 60s TTL. This does not, and
 * the journal list is the precedent rather than the Tasks page:
 * `listLogEntriesPaginated` reads straight through because a history is read
 * right after it changes.
 *
 * Two reasons, and the second is the one that decided it:
 *
 *  1. **Freshness is the point.** A farmer taps a parcel to see what they just
 *     recorded on it. A minute of "the task I made is not here" is the
 *     #1738-shaped confusion — a correct row and a stale view, with nothing
 *     saying which.
 *  2. **The cache could not be invalidated correctly anyway.** The id union
 *     depends on `TaskLink` AND `OperationParcel`. Adding a parcel line to an
 *     existing job changes what this route returns while writing no `Task`
 *     row, so a `task`-keyed cache version would not bump and the stale answer
 *     would persist for the whole TTL. Caching it correctly means a second
 *     invalidation key on a model that has never had one.
 *
 * The consequence for `mayDelete` is the good one, and it is stronger than
 * threading a projection through the cache: `taskListSelect` always projects
 * `createdByUserId` and `treatmentGroupId`, so the flag is computed from real
 * inputs on every row and is never OMITTED. #2406's stale-projection hazard
 * cannot arise on a path that does not cache.
 *
 * ## The 404 belongs to the PARCEL and never to its tasks
 *
 * A parcel that exists and has no tasks answers `200 { rows: [], truncated:
 * false }`. Conflating the two would make "nothing recorded here yet"
 * indistinguishable from "wrong id", so a client could not tell an untouched
 * field from a typo — the same split `listTaskParcels` makes in the other
 * direction.
 *
 * ## Status is NOT filtered here
 *
 * Every status is returned, terminal ones included, because the phone files
 * the terminal three under «Архив» and the rest under current. That split is
 * the client's: the status enum is already the contract, so a server-side
 * grouping would freeze a UI decision behind a deploy for no gain. If a count
 * badge ever needs one authoritative split, that is the moment to move it.
 */
export async function listTasksForParcel(
    ctx: RequestContext,
    parcelId: string,
): Promise<{ rows: Awaited<ReturnType<typeof listTasks>>; truncated: boolean }> {
    assertCanReadTasks(ctx);
    return runInTenantContext(ctx, async (db) => {
        // Resolved rather than trusted: the id reads below are both
        // tenant-scoped, so a cross-tenant parcel would answer an empty list —
        // which reads as "an untouched field" rather than "not yours".
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');

        const { ids, truncated: idsTruncated } = await parcelTaskIds(db, ctx, parcelId);

        // `PAGE + 1` is the repo's truncation probe — one extra row is cheaper
        // than a second COUNT, and its presence IS the answer.
        const rows = await WorkItemRepository.listRowsByIds(db, ctx, ids, {
            take: PARCEL_TASKS_PAGE + 1,
        });
        const page = rows.slice(0, PARCEL_TASKS_PAGE);

        return {
            rows: withMayDelete(ctx, page),
            // Either bound counts. A client that only saw the row cap would
            // read a history truncated at the ID stage as complete.
            truncated: idsTruncated || rows.length > PARCEL_TASKS_PAGE,
        };
    });
}

/**
 * The parcels a task touches, as a map needs them: `{ id, name, geometry }`.
 *
 * Contract agreed with agrent-ios and recorded on #1391 — read that before
 * changing any of the four decisions below, because each was chosen against an
 * alternative rather than by default.
 *
 * **Uniform across task types.** A FIELD_OPERATION's parcels come from its
 * lines and every other type's come from its PARCEL links, and both arrive in
 * the same shape. The client draws a field operation from the field-operation
 * detail route anyway (that one carries per-line status and the location
 * backdrop); answering here too costs nothing and means one decoder.
 *
 * **Status-free.** Per-parcel operation status stays on the field-operation
 * route. Putting it here would make this endpoint's meaning depend on the task
 * type, which is the thing "uniform" buys.
 *
 * **No `boundsJson`.** It was an untyped `{}` in the spec, which is how a
 * client ends up decoding a four-number array by observation.
 */
export async function listTaskParcels(ctx: RequestContext, taskId: string): Promise<ParcelSummaryGeo[]> {
    await assertMayReadTask(ctx, taskId);
    return runInTenantContext(ctx, async (db) => {
        // The 404 belongs to the TASK and never to its parcels: a task that
        // exists and links none answers `200 []`. Conflating them would make
        // "no parcels yet" indistinguishable from "wrong id", so a client
        // could not tell a typo from an empty field map.
        const task = await WorkItemRepository.findBareById(db, ctx, taskId);
        if (!task) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');

        const parcelIds = await taskParcelIds(db, ctx, taskId);

        // Ordering (name, then id) is the repository's, because it is part of
        // the response contract rather than this function's preference.
        return ParcelRepository.listSummariesByIds(db, ctx, parcelIds);
    });
}

export async function addTaskLink(ctx: RequestContext, taskId: string, entityType: string, entityId: string, relation?: string) {
    assertCanWriteTasks(ctx, 'edit');
    const result = await runInTenantContext(ctx, async (db) => {
        const link = await TaskLinkRepository.link(db, ctx, taskId, entityType, entityId, relation);
        await logEvent(db, ctx, {
            action: 'TASK_LINKED',
            entityType: 'Task',
            entityId: taskId,
            details: `Linked to ${entityType} ${entityId}`,
            // The TARGET belongs in the structured payload, not only in the
            // prose and `metadata` (#2109). `RelationshipSchema` requires
            // sourceId / targetEntity / targetId, and without them the row
            // recorded that something was linked without recording to what —
            // a reader of the `AuditDetails` union got a member-less row.
            // The Evidence pair in this same file (`attachEvidenceToTask`)
            // already did it this way; these two were the inconsistency.
            detailsJson: {
                category: 'relationship',
                operation: 'linked',
                sourceEntity: 'Task',
                sourceId: taskId,
                targetEntity: entityType,
                targetId: entityId,
                ...(relation ? { relation } : {}),
            },
            metadata: { entityType, entityId, relation },
        });
        return link;
    });
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

export async function removeTaskLink(ctx: RequestContext, linkId: string) {
    assertCanWriteTasks(ctx, 'edit');
    const outcome = await runInTenantContext(ctx, async (db) => {
        const result = await TaskLinkRepository.unlink(db, ctx, linkId);
        if (!result) throw codedNotFound('TASK_LINK_NOT_FOUND', 'That task link was not found.');
        await logEvent(db, ctx, {
            action: 'TASK_UNLINKED',
            entityType: 'Task',
            entityId: linkId,
            details: `Removed link to ${result.entityType} ${result.entityId}`,
            // Named from the deleted row, which `unlink` now returns instead
            // of `true` — see its docblock. Before this the row said only
            // "Removed task link" and carried a link id, so neither the prose
            // nor the payload said what had been unlinked.
            detailsJson: {
                category: 'relationship',
                operation: 'unlinked',
                sourceEntity: 'Task',
                sourceId: result.taskId,
                targetEntity: result.entityType,
                targetId: result.entityId,
                ...(result.relation ? { relation: result.relation } : {}),
            },
        });
        return result;
    });
    await bumpEntityCacheVersion(ctx, 'task');
    return outcome;
}

// ─── Evidence ───
//
// Task evidence mirrors the practice Evidence tab. A task attaches
// Evidence entities directly via `Evidence.taskId` (no separate link
// table — unlike practices, which carry a PracticeEvidenceLink bridge).
// The shared <EvidenceSubTable> renders the `{ links, evidence }`
// payload identically; for tasks `links` is always empty.

/**
 * Task Evidence tab payload — same `{ links, evidence }` shape the
 * practice Evidence tab returns, so the shared sub-table can render it
 * unchanged.
 */
export async function getTaskEvidenceTab(ctx: RequestContext, taskId: string) {
    await assertMayReadTask(ctx, taskId);
    assertNotWithheld(ctx, 'evidence.view');
    return runInTenantContext(ctx, async (db) => {
        const task = await db.task.findFirst({
            where: { id: taskId, tenantId: ctx.tenantId },
            select: { id: true },
        });
        if (!task) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        const evidence = await db.evidence.findMany({
            where: { taskId, tenantId: ctx.tenantId, deletedAt: null },
            orderBy: { createdAt: 'desc' },
        });
        return { links: [], evidence };
    });
}

/**
 * Attach a URL as evidence on a task — mirrors the practice "+ Evidence"
 * URL path. Creates a LINK-type Evidence row pointing at the task. File
 * uploads go through `/evidence/uploads` (uploadEvidenceFile) with a
 * `taskId`, exactly like practices.
 */
export async function linkTaskEvidence(
    ctx: RequestContext,
    taskId: string,
    data: { url: string; note?: string | null },
) {
    assertCanWriteTasks(ctx, 'edit');
    assertNotWithheld(ctx, 'evidence.upload');
    const url = data.url.trim();
    const note = data.note ? sanitizePlainText(data.note) : null;
    const result = await runInTenantContext(ctx, async (db) => {
        const task = await db.task.findFirst({
            where: { id: taskId, tenantId: ctx.tenantId },
            select: { id: true },
        });
        if (!task) throw codedNotFound('TASK_NOT_FOUND', 'Task not found');
        const evidence = await db.evidence.create({
            data: {
                tenantId: ctx.tenantId,
                taskId,
                type: 'LINK',
                title: note || url,
                content: url,
                status: 'DRAFT',
                ownerUserId: ctx.userId,
            },
        });
        await logEvent(db, ctx, {
            action: 'TASK_EVIDENCE_LINKED',
            entityType: 'Task',
            entityId: taskId,
            // Not the address: it can hold a file's name, and a shared link opens
            // for whoever reads it (#3812).
            details: `Evidence linked: ${evidenceRef(evidence.id)}`,
            detailsJson: { category: 'relationship', operation: 'linked', sourceEntity: 'Task', sourceId: taskId, targetEntity: 'Evidence', targetId: evidence.id, relation: 'LINK' },
        });
        return evidence;
    });
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

/**
 * Detach evidence from a task — clears `Evidence.taskId` so the row
 * stays in the Evidence Library but no longer shows on this task's
 * Evidence tab (mirrors practice evidence unlink: the association is
 * removed, the evidence survives).
 */
export async function unlinkTaskEvidence(
    ctx: RequestContext,
    taskId: string,
    evidenceId: string,
) {
    assertCanWriteTasks(ctx, 'edit');
    assertNotWithheld(ctx, 'evidence.edit');
    const outcome = await runInTenantContext(ctx, async (db) => {
        const evidence = await db.evidence.findFirst({
            where: { id: evidenceId, taskId, tenantId: ctx.tenantId },
            select: { id: true },
        });
        if (!evidence) throw codedNotFound('TASK_EVIDENCE_NOT_FOUND', 'That task evidence was not found.');
        await db.evidence.update({
            where: { id: evidenceId },
            data: { taskId: null },
        });
        await logEvent(db, ctx, {
            action: 'TASK_EVIDENCE_UNLINKED',
            entityType: 'Task',
            entityId: taskId,
            details: `Evidence unlinked: ${evidenceRef(evidenceId)}`,
            detailsJson: { category: 'relationship', operation: 'unlinked', sourceEntity: 'Task', sourceId: taskId, targetEntity: 'Evidence', targetId: evidenceId },
        });
        return { success: true };
    });
    await bumpEntityCacheVersion(ctx, 'task');
    return outcome;
}

// ─── Comments ───

export async function listTaskComments(ctx: RequestContext, taskId: string) {
    await assertMayReadTask(ctx, taskId);
    return runInTenantContext(ctx, (db) => TaskCommentRepository.listByTask(db, ctx, taskId));
}

/**
 * Post a comment on a task.
 *
 * Honours `Idempotency-Key`. A comment typed in a field and replayed over a
 * flaky link must land once: the key rides in as `clientMutationId`, and a
 * replay returns the ORIGINAL comment.
 *
 * The replay returns early and does NO further work, which matters more than
 * the row — the write below also logs an audit event and bumps the task cache
 * version, and a second pass would duplicate both even if the row itself were
 * deduped. Same reasoning as `createFarmTask`.
 *
 * The permission check stays FIRST, ahead of the replay read, and that is the
 * opposite of `createFarmTask`, which checks its replay before
 * `assertNotPastDueRestricted`. The difference is the kind of gate: a
 * time-based gate can expire between the first attempt and the retry, so
 * checking it first would tell a client its write failed when the comment is
 * already posted. A permission gate does not change under a retry, and
 * someone who may not comment on a task should not be able to read a comment
 * back out of it either.
 */
export async function addTaskComment(
    ctx: RequestContext,
    taskId: string,
    body: string,
    idempotencyKey?: string | null,
) {
    assertCanCommentOnTasks(ctx);
    await assertMayReadTask(ctx, taskId);

    if (idempotencyKey) {
        const existing = await runInTenantContext(ctx, (db) =>
            TaskCommentRepository.findByClientMutationId(db, ctx, taskId, idempotencyKey),
        );
        if (existing) return existing;
    }

    // Epic C.5 — comments today are plain text. Strip any HTML the
    // client tries to inject before persistence so a future renderer
    // change (Markdown, HTML preview) can never accidentally re-enable
    // a stored XSS vector.
    const safeBody = sanitizePlainText(body);
    let result;
    try {
        result = await runInTenantContext(ctx, async (db) => {
            const comment = await TaskCommentRepository.add(
                db,
                ctx,
                taskId,
                safeBody,
                idempotencyKey,
            );
            await logEvent(db, ctx, {
                action: 'TASK_COMMENT_ADDED',
                entityType: 'Task',
                entityId: taskId,
                details: 'Comment added',
                detailsJson: { category: 'custom', event: 'task_comment_added' },
                metadata: { commentId: comment.id },
            });
            return comment;
        });
    } catch (err) {
        // Race backstop: two replays of the same queued comment reach the
        // unique (tenantId, clientMutationId) index together. The loser's
        // INSERT fails, so its transaction is ALREADY rolled back by the time
        // this runs — which is why the re-read opens a FRESH
        // `runInTenantContext` rather than reusing the one above. A caught JS
        // error does not un-poison an aborted Postgres transaction; catching
        // outside the transaction is what makes the recovery legal.
        if (idempotencyKey && isUniqueViolation(err)) {
            const winner = await runInTenantContext(ctx, (db) =>
                TaskCommentRepository.findByClientMutationId(db, ctx, taskId, idempotencyKey),
            );
            if (winner) return winner;
        }
        throw err;
    }
    await bumpEntityCacheVersion(ctx, 'task');
    return result;
}

/** A note is free text; the cap stops one request storing an essay. */
const MAX_PARCEL_COMMENT_LENGTH = 2_000;

/**
 * Add a note to a PARCEL, tied to no task (owner ruling 2026-11-06).
 *
 * «Коментари» on the parcel history page. It appears in
 * `listParcelComments` as `kind: 'PARCEL'` alongside task comments and
 * closing notes, which is why it lives here rather than in
 * `parcel-history.ts`: the list that reads it is here, and splitting the
 * writer from the reader is how the two drift about what a row means.
 *
 * ## The same idempotency shape as `addTaskComment`, including its race
 *
 * The phone queues notes offline and replays them with the outbox item id as
 * the key. The pre-read is cheap; the catch is the backstop for two replays
 * arriving together, and it opens a FRESH `runInTenantContext` deliberately —
 * the loser's INSERT aborted its transaction, and a caught JS error does not
 * un-poison an aborted Postgres transaction. Catching outside the transaction
 * is what makes the recovery legal.
 *
 * ## `assertCanCommentOnTasks`, reused rather than invented
 *
 * A farm member who may comment on a task may comment on a field. Minting a
 * second permission for this would let the two drift, and there is no case
 * where the answers should differ.
 */
export async function addParcelComment(
    ctx: RequestContext,
    parcelId: string,
    body: string,
    idempotencyKey?: string | null,
) {
    assertCanCommentOnTasks(ctx);

    // Sanitise BEFORE the blank check, because `sanitizePlainText` trims: a
    // body of three spaces must be refused rather than stored as ''.
    const safeBody = sanitizePlainText(body);
    if (!safeBody) {
        throw codedBadRequest('PARCEL_COMMENT_EMPTY', 'A note cannot be empty.');
    }
    if (safeBody.length > MAX_PARCEL_COMMENT_LENGTH) {
        throw codedBadRequest('PARCEL_COMMENT_TOO_LONG', 'That note is too long.', {
            max: MAX_PARCEL_COMMENT_LENGTH,
        });
    }

    if (idempotencyKey) {
        const existing = await runInTenantContext(ctx, (db) =>
            db.parcelComment.findFirst({
                where: { tenantId: ctx.tenantId, parcelId, clientMutationId: idempotencyKey },
            }),
        );
        if (existing) return existing;
    }

    try {
        return await runInTenantContext(ctx, async (db) => {
            // The 404 belongs to the PARCEL, as everywhere else in this
            // archive. Checked INSIDE the transaction so the existence read and
            // the write share one tenant binding.
            const parcel = await db.parcel.findFirst({
                where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
                select: { id: true },
            });
            if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');

            const note = await db.parcelComment.create({
                data: {
                    tenantId: ctx.tenantId,
                    parcelId,
                    body: safeBody,
                    createdByUserId: ctx.userId,
                    clientMutationId: idempotencyKey || null,
                },
            });
            await logEvent(db, ctx, {
                action: 'PARCEL_COMMENT_ADDED',
                entityType: 'Parcel',
                entityId: parcelId,
                details: 'Note added to parcel',
                detailsJson: { category: 'custom', event: 'parcel_comment_added' },
                // The note's id, NOT its body: `details` is dropped by the
                // audit stream and the body is an encrypted column.
                metadata: { commentId: note.id },
            });
            return note;
        });
    } catch (err) {
        if (idempotencyKey && isUniqueViolation(err)) {
            const winner = await runInTenantContext(ctx, (db) =>
                db.parcelComment.findFirst({
                    where: { tenantId: ctx.tenantId, parcelId, clientMutationId: idempotencyKey },
                }),
            );
            if (winner) return winner;
        }
        throw err;
    }
}

/**
 * Remove a note from a parcel — the AUTHOR, or a farm ADMIN/OWNER.
 *
 * Owner ruling 2026-11-06. The ask was "author or farm ADMIN", chosen over
 * author-only with the consequence named: one member can erase another's field
 * observation, so the audit entry is part of the ruling rather than a trimming.
 *
 * ## Soft, and explicitly so
 *
 * The row is RETAINED with a `deletedAt`; {@link listParcelComments} filters it
 * out. That keeps a removal recoverable by hand and leaves the
 * `PARCEL_COMMENT_DELETED` audit entry pointing at a row that still exists —
 * an audit trail whose subject has been hard-deleted records that something
 * happened to something.
 *
 * `ParcelComment` is deliberately absent from `SOFT_DELETE_TARGETS`, so the
 * column is applied here rather than by the extension (the
 * `LocationRepository` precedent). Joining that registry enrols the model in
 * `retention-purge`, which HARD deletes after a retention window — a schedule
 * nobody has chosen for a farmer's field notes, and not a decision to make as
 * a side effect of wanting one `delete()` to become an `update()`.
 *
 * ## One 404 for four different refusals
 *
 * Missing, already deleted, another parcel's, or somebody else's note with a
 * non-admin caller all answer the same contentless `PARCEL_COMMENT_NOT_FOUND`.
 * A distinct "that is not yours" would confirm a note exists at an id the
 * caller may not read — the existence-hiding rule this archive applies to
 * every other negative. It is the SAME code and status in all four cases, not
 * merely a 404 each: the tests assert that as a comparison.
 *
 * The authorisation read and the write share one transaction and one tenant
 * binding, so a note cannot be re-owned between the check and the update.
 */
export async function deleteParcelComment(
    ctx: RequestContext,
    parcelId: string,
    commentId: string,
) {
    // The same gate as writing one: a member who may comment may manage their
    // own note. ADMIN is checked separately below, for OTHER people's notes.
    assertCanCommentOnTasks(ctx);

    await runInTenantContext(ctx, async (db) => {
        const note = await db.parcelComment.findFirst({
            where: { id: commentId, parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, createdByUserId: true },
        });
        // Contentless, and deliberately indistinguishable from the refusal
        // below — see the docblock.
        if (!note) throw codedNotFound('PARCEL_COMMENT_NOT_FOUND', 'Note not found.');

        const isAuthor = note.createdByUserId === ctx.userId;
        if (!isAuthor && !ctx.permissions.canAdmin) {
            throw codedNotFound('PARCEL_COMMENT_NOT_FOUND', 'Note not found.');
        }

        // Conditional on `deletedAt: null`, so two concurrent deletes do not
        // both claim the removal and write two audit entries for one act.
        const claimed = await db.parcelComment.updateMany({
            where: { id: commentId, tenantId: ctx.tenantId, deletedAt: null },
            data: { deletedAt: new Date() },
        });
        if (claimed.count === 0) {
            throw codedNotFound('PARCEL_COMMENT_NOT_FOUND', 'Note not found.');
        }

        await logEvent(db, ctx, {
            // A domain verb, matching `PARCEL_COMMENT_ADDED` next door. A
            // canonical `SOFT_DELETE` on `entityType: 'Parcel'` would read as
            // the PARCEL having been deleted, which is a different and alarming
            // claim — the audit-verb rule's "the row-level shape understates
            // the event", in the direction that matters.
            action: 'PARCEL_COMMENT_DELETED',
            entityType: 'Parcel',
            entityId: parcelId,
            details: 'Note removed from parcel',
            detailsJson: { category: 'custom', event: 'parcel_comment_deleted' },
            // The note's id and WHICH rule allowed it — never the body, which
            // is an encrypted column, and never the author's id, which would
            // put a second person in a record of this person's act.
            metadata: { commentId, deletedOwn: isAuthor },
        });
    });
}

// ─── Metrics ───

export async function getTaskMetrics(ctx: RequestContext) {
    assertCanReadTasks(ctx);
    return runInTenantContext(ctx, (db) => WorkItemRepository.metrics(db, ctx, mayList(ctx).onlyAssignedTo));
}

// ─── Activity Feed ───

/**
 * The task's activity list — #3264.
 *
 * ## SELECT, not include, and the list is the contract
 *
 * This read used `include: { user: { select: { id, name, email } } }` and the
 * route returned the rows unmapped, so a caller got the actor's EMAIL plus the
 * whole `AuditLog` row: `diffJson` (the changed row, and `Task.description` /
 * `Task.resolution` are encrypted columns, so prior values since edited away),
 * `detailsJson`, `metadataJson`, `recordIds`, `details`, and the hash chain's
 * `entryHash` / `previousHash`. Anything passing `assertCanReadTasks` could
 * read it, which includes READER and the deliberately-confined MECHANISATOR.
 *
 * Narrowed with `select` rather than mapped afterwards, deliberately: `email`
 * is an `ENCRYPTED_FIELDS` column, so not selecting it means the client
 * extension never decrypts it. Mapping after the read would have produced the
 * same payload while still pulling the plaintext into memory.
 *
 * The web activity tab rendered exactly `user?.name`, `action` and
 * `createdAt`, and agrent-ios confirmed on 2026-11-27 that the phone never
 * calls this route at all — checked against `Tests/Contract/app-routes.txt`,
 * the enforced list of every path that app builds. So nothing lost a field.
 *
 * ## Why `User.name` STAYS
 *
 * P9.3 renders a published `PersonProfile.displayName` rather than
 * `User.name`, and the question was whether this should too. It should not,
 * per agrent-ios 2026-11-27 — their view rather than an owner ruling, and
 * recorded here so it is not reopened blind. This is a TENANT surface whose
 * readers are colleagues who already see each other by that name in the
 * member list, the assignee picker and the task rows; `PersonProfile` is an
 * opt-in publication for the PUBLIC social surfaces, and requiring it here
 * would render a nameless placeholder for nearly everybody, because almost
 * nobody has published one. Nothing is disclosed to a reader who could not
 * already see it.
 *
 * NOT annotated with `TaskActivityDTO`. Every DTO in `lib/dto` describes the
 * WIRE shape — `createdAt` is an ISO string there — while a usecase returns
 * what Prisma gives it, with `createdAt` a `Date` that `jsonResponse`
 * serialises. No usecase in this codebase annotates with those schemas, and
 * the one place the two must agree is the spec, which `tasks.paths.ts`
 * references directly.
 */
export async function getTaskActivity(ctx: RequestContext, taskId: string) {
    await assertMayReadTask(ctx, taskId);
    return runInTenantContext(ctx, (db) =>
        db.auditLog.findMany({
            where: { tenantId: ctx.tenantId, entity: 'Task', entityId: taskId },
            orderBy: { createdAt: 'desc' },
            take: 50,
            // The DTO's field list, and nothing beyond it. `AuditLog.userId`
            // is nullable, so `user` is null for a SYSTEM actor and the web
            // renders its own fallback label for that.
            select: {
                id: true,
                action: true,
                createdAt: true,
                user: { select: { id: true, name: true } },
            },
        })
    );
}

// ─── Bulk Actions ───

export async function bulkAssignTasks(ctx: RequestContext, taskIds: string[], assigneeUserId: string | null) {
    assertCanWriteTasks(ctx, 'assign');
    const outcome = await runInTenantContext(ctx, async (db) => {
        await assertActiveMembers(db, ctx, assigneeUserId);
        // The rows this farm actually has: an id that matches nothing gets no
        // entry in the trail and no place in the summary.
        const written = (await WorkItemRepository.listByIds(db, ctx, taskIds)).map((r) => r.id);
        const result = await WorkItemRepository.bulkAssign(db, ctx, written, assigneeUserId);
        for (const id of written) {
            await logEvent(db, ctx, {
                action: 'TASK_ASSIGNED',
                entityType: 'Task',
                entityId: id,
                details: assigneeUserId ? `Bulk assigned to ${assigneeUserId}` : 'Bulk unassigned',
                detailsJson: { category: 'custom', event: 'task_assigned' },
                metadata: { assigneeUserId, bulk: true },
            });
        }
        return { result, written };
    });
    // Between the commit and the cache bump, like the single-task emits: a
    // notification write inside the transaction would couple its failure to
    // the task write, and after the bump it would race a stale cache read.
    await emitBulkAssignedNotification(ctx, outcome.written, assigneeUserId);
    await bumpEntityCacheVersion(ctx, 'task');
    return outcome.result;
}

export async function bulkSetTaskStatus(ctx: RequestContext, taskIds: string[], status: string, resolution?: string) {
    assertCanWriteTasks(ctx, 'edit');

    // `resolution` is an ENCRYPTED_FIELDS column. Sanitise BEFORE the
    // terminal-status emptiness gate below, so a resolution consisting only
    // of markup fails "a resolution is required" rather than being stored as
    // a satisfying non-empty string that renders as nothing.
    if (resolution !== undefined) {
        resolution = sanitizePlainText(resolution);
    }

    // Audit Coherence S8 (2026-05-24) — bulk path enforces the same
    // resolution + transition gates as the single-task path. Bulk
    // operations are an admin convenience, not an escape hatch.
    if (isTerminalStatus(status)) {
        const trimmed = (resolution ?? '').trim();
        if (!trimmed) {
            throw badRequest(
                `A resolution is required when moving a task to ${status}.`,
            );
        }
        resolution = trimmed;
    }

    const outcome = await runInTenantContext(ctx, async (db) => {
        // Pre-fetch the current state of every requested task so we
        // can (a) refuse the WHOLE batch if any row is on an illegal
        // transition (no partial writes), and (b) emit a per-row
        // audit entry with the REAL fromStatus instead of the prior
        // hardcoded null.
        const existingRows = await WorkItemRepository.listByIds(db, ctx, taskIds);
        const existingMap = new Map(existingRows.map((r) => [r.id, r.status]));

        // First pass — all-or-nothing transition validation.
        for (const id of taskIds) {
            const fromStatus = existingMap.get(id);
            if (!fromStatus) {
                throw codedNotFound('TASK_NOT_FOUND', `Task ${id} not found`);
            }
            const err = checkWorkItemTransition(fromStatus, status);
            if (err) {
                throw badRequest(
                    `Cannot bulk-transition task ${id}: ${formatTransitionError(err)}`,
                );
            }
        }

        const result = await WorkItemRepository.bulkSetStatus(db, ctx, taskIds, status, resolution);
        for (const id of taskIds) {
            const fromStatus = existingMap.get(id) ?? null;
            await logEvent(db, ctx, {
                action: 'TASK_STATUS_CHANGED',
                entityType: 'Task',
                entityId: id,
                details: `Bulk status changed to ${status}`,
                detailsJson: {
                    category: 'status_change',
                    entityName: 'Task',
                    fromStatus,
                    toStatus: status,
                },
                metadata: { status, hasResolution: Boolean(resolution), bulk: true },
            });
        }
        return result;
    });
    await bumpEntityCacheVersion(ctx, 'task');
    return outcome;
}

export async function bulkSetTaskDueDate(ctx: RequestContext, taskIds: string[], dueAt: string | null) {
    assertCanWriteTasks(ctx, 'edit');
    const outcome = await runInTenantContext(ctx, async (db) => {
        const rows = await WorkItemRepository.listByIds(db, ctx, taskIds);
        assertCanEditTasks(ctx, rows);
        const written = rows.map((r) => r.id);
        const result = await WorkItemRepository.bulkSetDueDate(db, ctx, written, dueAt);
        for (const id of written) {
            await logEvent(db, ctx, {
                action: 'TASK_UPDATED',
                entityType: 'Task',
                entityId: id,
                details: `Bulk due date set to ${dueAt || 'none'}`,
                detailsJson: { category: 'entity_lifecycle', entityName: 'Task', operation: 'updated', summary: 'TASK_UPDATED' },
                metadata: { dueAt, bulk: true },
            });
        }
        return { result, affected: rows };
    });
    await emitBulkRescheduledNotification(ctx, outcome.affected);
    await bumpEntityCacheVersion(ctx, 'task');
    return outcome.result;
}

