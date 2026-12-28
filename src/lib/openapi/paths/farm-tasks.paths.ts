/**
 * Farm tasks — the operator's work queue, and the first screen a field
 * client opens.
 *
 * Two operations on one path, and they do NOT round-trip: the list returns
 * the narrow `taskListSelect` projection, while the create returns the full
 * Task row. A client that types its list rows from the create response will
 * find `tenantId`, `priority` and `description` missing at runtime.
 *
 * The request schema below is a MIRROR, not an import. `CreateFarmTaskSchema`
 * is declared inside `src/app/api/t/[tenantSlug]/farm-tasks/route.ts` and not
 * exported, and that module pulls in `@/app-layer/context` → prisma, which
 * spec generation cannot load (see the note in `helpers.ts`). The mirror is
 * kept field-for-field with the handler; the per-schema contract snapshot is
 * what makes a divergence visible in review.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { TaskDTOSchema } from '@/lib/dto/task.dto';
import { UserRefSchema } from '@/lib/dto/common';
import { op } from './helpers';
import { CreateFarmTaskSchema } from '@/lib/schemas';

// A ZodObject, because that is what the generator reads to build inline
// parameters — see the note on OperationInput.params.
const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

/**
 * Wire form of the list filters.
 *
 * `assigneeUserId` and `status` are `csvIdField()` / `csvEnumField()` — a
 * SINGLE comma-joined string on the wire that the handler splits into an
 * array, because that is how the multi-select facets serialise
 * (`filterStateToUrlParams` does `values.join(',')`). Documenting them as
 * arrays would tell a client to send `?status=A&status=B`, which the handler
 * reads as the last value only.
 */
const FarmTaskListQuery = z.object({
    assigneeUserId: z
        .string()
        .optional()
        .openapi({
            param: { name: 'assigneeUserId', in: 'query' },
            description:
                'Comma-separated user ids (max 100). Overrides the default "assigned to me". ' +
                'With `scope=all` an empty value means every assignee.',
            example: 'usr_01HG7,usr_01HG8',
        }),
    status: z
        .string()
        .optional()
        .openapi({
            param: { name: 'status', in: 'query' },
            description:
                'Comma-separated WorkItemStatus members: OPEN, TRIAGED, IN_PROGRESS, BLOCKED, ' +
                'PENDING_REVIEW, RESOLVED, CLOSED, CANCELED. An unknown member is a 400 for the ' +
                'WHOLE request — a filter that silently drops a member would widen the result ' +
                'set past what the operator asked for.',
            example: 'OPEN,IN_PROGRESS',
        }),
    open: z
        .enum(['1', 'true'])
        .optional()
        .openapi({
            param: { name: 'open', in: 'query' },
            description:
                'Only the caller’s OUTSTANDING work — OPEN/TRIAGED/IN_PROGRESS/BLOCKED. Drops ' +
                'PENDING_REVIEW as well as the terminal statuses: a field operation whose ' +
                'parcels are all marked is the reviewer’s turn, not the operator’s. It is a ' +
                'PRESENCE flag once it validates — the handler tests `!== undefined`, not the ' +
                'value — but only `1` and `true` validate; anything else is a 400, so there is ' +
                'no way to send `open=0` and mean "off". Omit it instead.',
        }),
    scope: z
        .enum(['mine', 'all'])
        .optional()
        .openapi({
            param: { name: 'scope', in: 'query' },
            description:
                '`mine` (default) → tasks assigned to the caller. `all` → every FARM_TASK and ' +
                'FIELD_OPERATION in the tenant, for the manager queue. A MECHANISATOR gets only ' +
                'their own tasks whatever is sent here or in `assigneeUserId`.',
        }),
});

/**
 * The list projection — `taskListSelect` in `WorkItemRepository`, exactly.
 *
 * Narrower than `Task`: no `tenantId`, `description`, `priority`, `source`,
 * `resolution` or `metadataJson`. Stated as its own component rather than
 * reusing `Task` because the difference is the bug a client would otherwise
 * write.
 */
const FarmTaskListItem = z
    .object({
        id: z.string(),
        key: z.string().nullable().optional(),
        title: z.string(),
        type: z.string().openapi({ description: 'FARM_TASK or FIELD_OPERATION — the queue merges both.' }),
        severity: z.string().nullable().optional(),
        status: z.string(),
        dueAt: z.string().datetime().nullable().optional(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
        completedAt: z
            .string()
            .datetime()
            .nullable()
            .optional()
            .openapi({
                description:
                    'When the work was completed, for «Завършена на …». Set on `RESOLVED` and `CLOSED` only — **`null` for a `CANCELED` task as well as an open one**, so do not render a date merely because the status is terminal (`isCompletedStatus` is deliberately narrower than `isTerminalStatus`, and that gap is the point).' +
                    '\n\n**Do not substitute `updatedAt`.** Any later edit to a closed task moves it, so a task completed in March and re-assigned in September would report September. That is why this field exists rather than a client-side derivation.' +
                    '\n\nPresent for historical tasks too: the column has always been written, so a completion date is correct retroactively with no backfill.',
            }),
        assigneeUserId: z.string().nullable().optional(),
        assignee: UserRefSchema.nullable().optional(),
        parcelIds: z.array(z.string()).openapi({
            description:
                'Every parcel this task touches — PARCEL task links AND, for a field '
                + 'operation, its operation lines, deduplicated. The same union '
                + '`GET /tasks/{taskId}/parcels` returns, because a field operation reaches its '
                + 'parcels through its LINES and `?linkedEntityType=PARCEL` would silently omit '
                + 'every planned spray.\n\n'
                + 'Present so a client can count a queue per parcel — the numbers on a '
                + 'MECHANISATOR\'s whole-farm map — without one request per row on rural LTE '
                + '(#2474). ALWAYS an array: a task touching no parcel sends `[]`, never an '
                + 'absent field, so a caller need not tell the two apart.\n\n'
                + 'Computed per request rather than cached. Adding a parcel to an existing field '
                + 'operation writes an `OperationParcel` row and no `Task` row, so a task-keyed '
                + 'cache version would not bump and stale ids would be served for the TTL.',
            example: ['cmvtj2kbu000kt50d70cg1ody'],
        }),
        mayDelete: z.boolean().optional().openapi({
            description:
                'Whether THIS caller may delete THIS task \u2014 the flag to gate a «\u0418\u0437\u0442\u0440\u0438\u0439» '
                + 'control on (#2395). Declared here as well as on `TaskListItem` because BOTH list '
                + 'routes carry it: a client should not have to know which list it is reading to '
                + 'know whether to draw a delete.\n\n'
                + 'Covers all three refusals `DELETE /tasks/{taskId}` can give \u2014 `canWrite`, '
                + 'creator-or-admin (`TASK_DELETE_NOT_PERMITTED`), and whether the task is one '
                + 'block\u2019s share of a recorded treatment (`TASK_BELONGS_TO_TREATMENT`, which binds '
                + 'administrators too). See `TaskListItem.mayDelete` for the full reasoning.\n\n'
                + '**Read it as `mayDelete === false`, never `!mayDelete`**: an absent field is a '
                + 'row cached before it existed, and a stale denial costs a farmer their own task.',
        }),
    })
    .passthrough()
    .openapi('FarmTaskListItem', {
        description:
            'One row of the operator queue. This is the `taskListSelect` projection, NOT the ' +
            'full Task returned by the create — it carries no tenantId, description or ' +
            'metadataJson.' +
            '\n\n`priority` was previously named here as an omission and is not one: the ' +
            'projection has carried it since the list became orderable by it. It reaches you ' +
            'through `.passthrough()` rather than as a declared field.',
    });



export function registerFarmTaskPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/farm-tasks',
        operationId: 'listFarmTasks',
        summary: 'List the operator’s farm-task queue',
        description:
            'FARM_TASK + FIELD_OPERATION rows, soonest-due first (null `dueAt` sinks to the ' +
            'bottom, newest `createdAt` breaks ties), capped at 200 AFTER the merge — so a ' +
            'tenant with more than 200 open jobs sees a truncated queue with no marker saying so. ' +
            'Carries a weak ETag and honours `If-None-Match` with a 304, which is what makes ' +
            'a focus-revalidate cheap on rural LTE.',
        tags: ['Farm tasks'],
        params: TenantParams,
        query: FarmTaskListQuery,
        success: {
            status: 200,
            description: 'A flat array of queue rows (never an envelope).',
            schema: z.array(FarmTaskListItem),
        },
        extraResponses: {
            304: {
                description:
                    'Not Modified — the payload still matches the `If-None-Match` tag the client sent.',
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/farm-tasks',
        operationId: 'createFarmTask',
        summary: 'Create a farm task',
        description:
            'Send `Idempotency-Key` ALWAYS, minted BEFORE the first attempt and reused on every ' +
            'retry of the same logical write — the outbox uses its queue-item id. The server ' +
            'stores it as `clientMutationId` under a unique (tenantId, clientMutationId) index, ' +
            'scoped to `type: FARM_TASK`, and returns the ORIGINAL task on a replay. Without the ' +
            'header a re-send over flaky LTE mints a SECOND task, and creation is not just a row: ' +
            'it also writes an audit event, emits TASK_CREATED and enqueues an assignee ' +
            'notification, all of which would fire twice.',
        tags: ['Farm tasks'],
        params: TenantParams,
        body: CreateFarmTaskSchema,
        success: {
            status: 201,
            description:
                'The created Task — the FULL row, wider than a list item, with `assignee` and ' +
                '`createdBy` resolved. On an idempotent replay this is the ORIGINAL task, still ' +
                '201, but read back WITHOUT those two includes — treat both as optional rather ' +
                'than assuming the shape of the first response.',
            schema: TaskDTOSchema,
        },
    });
}
