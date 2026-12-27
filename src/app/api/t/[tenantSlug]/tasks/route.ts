import { TASK_DUE } from '@/lib/tasks/due-window';
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { listTasks, listTasksPaginated, createTask } from '@/app-layer/usecases/task';
import { withValidatedBody } from '@/lib/validation/route';
import { CreateTaskSchema } from '@/lib/schemas';
import { withApiErrorHandling } from '@/lib/errors/api';
import { z } from 'zod';
import { normalizeQ } from '@/lib/filters/query-helpers';
import { jsonResponse } from '@/lib/api-response';
import { LIST_BACKFILL_CAP, applyBackfillCap } from '@/lib/list-backfill-cap';
import { recordListPageRowCount } from '@/lib/observability/list-page-metrics';

const TaskQuerySchema = z.object({
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
    status: z.string().optional(),
    type: z.string().optional(),
    severity: z.string().optional(),
    priority: z.string().optional(),
    assigneeUserId: z.string().optional(),
    due: z.enum(TASK_DUE).optional(),
    q: z.string().optional().transform(normalizeQ),
    linkedEntityType: z.string().optional(),
    linkedEntityId: z.string().optional(),
}).strip();

export const GET = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    const sp = Object.fromEntries(req.nextUrl.searchParams.entries());
    const query = TaskQuerySchema.parse(sp);

    const hasPagination = query.limit || query.cursor;
    if (hasPagination) {
        const result = await listTasksPaginated(ctx, {
            limit: query.limit,
            cursor: query.cursor,
            filters: {
        // WorkItem filters are ARRAYS since the multi-select fix (they are
        // shared with the farm-tasks list). These two surfaces are
        // single-select, so wrap rather than widen their query contract.
                status: query.status ? [query.status as never] : undefined,
                type: query.type,
                severity: query.severity,
                priority: query.priority,
                assigneeUserId: query.assigneeUserId ? [query.assigneeUserId] : undefined,
                due: query.due,
                q: query.q,
                linkedEntityType: query.linkedEntityType,
                linkedEntityId: query.linkedEntityId,
            },
        });
        // Emit the `{ rows, nextCursor }` shape the client
        // `useCursorPagination` accumulator consumes — the same reshape the
        // journal route already does, and for the same reason.
        //
        // This branch used to return the use case's own `{ items, pageInfo }`
        // verbatim while the NON-paginated branch below returns `{ rows,
        // truncated }`. Two shapes from one endpoint, keyed differently, and
        // the divergence only springs LATER: a client decodes `rows` today,
        // adds `?limit` months afterwards for paging, and silently reads an
        // absent key — an empty array, no error, "no tasks" over a tenant
        // with hundreds. The bug is not in the code that adds pagination; it
        // was planted here and detonates there.
        //
        // Nothing consumed the old shape. `useCursorPagination` cannot read
        // it — it wants `rows`/`nextCursor` — so `/tasks` was not paginable
        // by this app's own hook at all.
        return jsonResponse({
            rows: result.items,
            nextCursor: result.pageInfo.nextCursor ?? null,
        });
    }

    // PR-9 — backfill cap. Mirrors the seven other list-page routes.
    // Ask for cap+1 rows; helper slices and reports `truncated`.
    // Client renders TruncationBanner above the table when the cap
    // fired.
    const tasks = await listTasks(
        ctx,
        {
            status: query.status ? [query.status as never] : undefined,
            type: query.type,
            severity: query.severity,
            priority: query.priority,
            assigneeUserId: query.assigneeUserId ? [query.assigneeUserId] : undefined,
            due: query.due,
            q: query.q,
            linkedEntityType: query.linkedEntityType,
            linkedEntityId: query.linkedEntityId,
        },
        { take: LIST_BACKFILL_CAP + 1 },
    );
    const result = applyBackfillCap(tasks);
    // PR-9 — row-count observability.
    recordListPageRowCount({
        entity: 'tasks',
        count: result.rows.length,
        truncated: result.truncated,
        tenantId: ctx.tenantId,
    });
    return jsonResponse(result);
});

export const POST = withApiErrorHandling(withValidatedBody(CreateTaskSchema, async (req, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }, body) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    const task = await createTask(ctx, body);
    return jsonResponse(task, { status: 201 });
}));
