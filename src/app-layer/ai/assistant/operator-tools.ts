/**
 * The assistant's tools for a МЕХАНИЗАТОР (agrent-ios#915). See
 * `operator-scope.ts` for why this role has a closed list of its own.
 *
 * A tool here is either written for this role, where the farm's version reads
 * wider than they may (every task, every kind of block, every screen), or taken
 * from the farm's list by name, where it already reads only what the role sees
 * on its own map (field risk).
 *
 * Each reads through a usecase, as `tools.ts` does, and for the same reason.
 */
import { WorkItemStatus } from '@prisma/client';
import { z } from 'zod';

import { TERMINAL_WORK_ITEM_STATUSES } from '@/app-layer/domain/work-item-status';
import type { RequestContext } from '@/app-layer/types';
import { getLocation, listLocationsPaginated } from '@/app-layer/usecases/location';
import { codedNotFound } from '@/lib/errors/types';
import { screenByKey, screenTitle } from '@/lib/assistant/screens';
import { enumLabel } from '@/lib/assistant/enum-labels';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { resolveRequestLocale } from '@/lib/i18n/request-locale';
import { TASK_DUE } from '@/lib/tasks/due-window';

import { ON_SCREEN_ARG } from './open-record';
import { openScreen } from './open-screen';
import { OPERATOR_SCREEN_KEYS, type OperatorToolName } from './operator-scope';
import { ownTasks } from './own-tasks';
import { proposeDraft, ProposeTaskCommentToolArgs } from './propose';
import { openTaskById, resolveOpenTask } from './task-words';
import type { AssistantTool } from './tools';

/** Rows of one list. The farm's lists stop at the same number. */
const MAX_ROWS = 20;

const DONE: ReadonlySet<string> = new Set(TERMINAL_WORK_ITEM_STATUSES);

const OwnTasksArgs = z
    .object({
        status: z.array(z.nativeEnum(WorkItemStatus)).max(8).optional(),
        due: z.enum(TASK_DUE).optional(),
    })
    .strict();

const FieldsArgs = z.object({}).strict();

const OwnScreenArgs = z
    .object({
        screen: z.enum(OPERATOR_SCREEN_KEYS),
        name: z.string().trim().min(1).max(120).optional(),
        suggestion: z.boolean().optional(),
        filters: z.object({ due: z.enum(TASK_DUE).optional() }).strict().optional(),
    })
    .strict();

const SCREEN_LIST = OPERATOR_SCREEN_KEYS.map((key) => {
    const screen = screenByKey(key);
    return screen ? `${key}: ${screenTitle(screen)}` : key;
}).join('; ');

const listOwnTasks: AssistantTool = {
    keyScopes: 'person',
    farmData: true,
    def: {
        name: 'list_farm_tasks',
        description:
            'The tasks assigned to THIS person and to nobody else, soonest due first. Without `status`: what they '
            + 'still have to do. Returns at most 20. It cannot show another person\'s tasks, and no argument changes that.',
        parameters: {
            type: 'object',
            properties: {
                status: {
                    type: 'array',
                    items: { type: 'string', enum: Object.values(WorkItemStatus) },
                    description: 'Only when they ask for finished tasks or for one state.',
                },
                due: { type: 'string', enum: [...TASK_DUE], description: 'Overdue, due today, tomorrow, or within seven days.' },
            },
            additionalProperties: false,
        },
    },
    args: OwnTasksArgs,
    isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
    link: { template: '/farm-tasks/[taskId]', idField: 'id', labelField: 'title' },
    run: async (ctx, args) => {
        const asked = OwnTasksArgs.parse(args);
        const mine = await ownTasks(ctx, asked);
        // «Какво свърших?» is about the latest, and only the first 20 are told.
        if (asked.status?.length && asked.status.every((status) => DONE.has(status))) mine.reverse();
        const locale = resolveRequestLocale();
        return {
            rows: await Promise.all(
                mine.slice(0, MAX_ROWS).map(async (task) => ({
                    id: task.id,
                    title: task.title,
                    status: await enumLabel('taskStatus', task.status, locale),
                    priority: task.priority,
                    dueOn: task.dueAt ? dayKeyInTz(new Date(task.dueAt), FARM_TIME_ZONE) : null,
                })),
            ),
            hasMore: mine.length > MAX_ROWS,
        };
    },
};

const prepareOwnTaskNote: AssistantTool = {
    keyScopes: 'person',
    farmData: true,
    def: {
        name: 'propose_task_comment',
        description:
            'PREPARE a note on ONE of this person\'s own open tasks, for them to confirm. Writes NOTHING. Use it when they '
            + 'want something written on a task («запиши към оранта, че чакаме гориво»). While the result has '
            + '`prepared: false`, ask what is `missing`, offering the `candidates`, then call again. Never send an id; '
            + 'never add to what they said. It does not close a task: that is done on the task itself.',
        parameters: {
            type: 'object',
            properties: {
                taskName: { type: 'string', description: 'A word or two from the title of the task, as said: «оранта».' },
                onScreen: ON_SCREEN_ARG,
                body: { type: 'string', description: 'The note, in the person\'s own words.' },
            },
            additionalProperties: false,
        },
    },
    args: ProposeTaskCommentToolArgs,
    proposes: 'task_comment',
    run: async (ctx, args, access) => {
        const { body, taskName, onScreen } = ProposeTaskCommentToolArgs.parse(args) as {
            body?: string;
            taskName?: string;
            onScreen?: true;
        };
        const shown = onScreen && access.openRecord?.kind === 'task' ? access.openRecord.id : undefined;
        const { task, unresolved } =
            shown !== undefined
                ? await openTaskById(ctx, shown)
                : taskName === undefined
                  ? { task: null, unresolved: [] }
                  : await resolveOpenTask(ctx, taskName);
        if (!task || !body) {
            return {
                prepared: false,
                missing: [...(task ? [] : ['which of their open tasks']), ...(body ? [] : ['what to write'])],
                unresolved,
                understood: { ...(body ? { body } : {}), ...(task ? { task: task.title } : {}) },
            };
        }
        const outcome = proposeDraft('task_comment', { body, chosenTask: task });
        if (!outcome.ok) throw new Error(outcome.message);
        return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
    },
};

const BlockRow = z.object({ id: z.string(), name: z.string() });

const listFields: AssistantTool = {
    keyScopes: 'person',
    farmData: true,
    def: {
        name: 'list_blocks',
        description:
            'The farm\'s блокове of land, as on the map: name and id. Use it to get a block id for analyze_block_risk. '
            + 'Do NOT use it to check a name the person said for open_screen, which finds blocks and parcels itself. '
            + 'Returns at most 20.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
    },
    args: FieldsArgs,
    isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
    link: { template: '/locations/[locationId]', idField: 'id', labelField: 'name' },
    // Land alone. Grain bins and stores are locations as well, and what the
    // farm stores is not this role's to ask about.
    run: async (ctx: RequestContext) => {
        const page = await listLocationsPaginated(ctx, { limit: MAX_ROWS, filters: { kind: ['FIELD'] } });
        return {
            rows: z.array(BlockRow).parse(page.items),
            hasMore: page.pageInfo?.hasNextPage === true,
        };
    },
};

const openOwnScreen: AssistantTool = {
    keyScopes: 'person',
    farmData: false,
    opensScreen: true,
    def: {
        name: 'open_screen',
        description:
            'OPEN a screen of the app for the person, when they ask to open, show or go to something («отвори…», «покажи ми…», '
            + '«заведи ме…») or ask what they have to do on a day (tasks.open, with `due`). Then call it in the SAME step as '
            + 'the tool that reads the answer. Send suggestion: true only when they did not ask for it: it shows a button '
            + 'instead of moving them. It writes nothing. `name` is the person\'s own words for ONE block, parcel or task of '
            + `theirs. These are the only screens there are, key: title. ${SCREEN_LIST}`,
        parameters: {
            type: 'object',
            properties: {
                screen: { type: 'string', enum: [...OPERATOR_SCREEN_KEYS] },
                name: { type: 'string', description: 'The name as the person said it.' },
                suggestion: { type: 'boolean', description: 'true only when neither the words nor the question ask for this screen.' },
                filters: {
                    type: 'object',
                    properties: { due: { type: 'string', enum: [...TASK_DUE], description: 'tasks.open only.' } },
                    additionalProperties: false,
                },
            },
            required: ['screen'],
            additionalProperties: false,
        },
    },
    args: OwnScreenArgs,
    run: async (ctx, args, access) =>
        openScreen(ctx, OwnScreenArgs.parse(args), { farmData: access.farmData, opens: access.opens }),
};

/**
 * The whole list. `shared` are the farm's own tools this role has unchanged;
 * handed in rather than imported, because `tools.ts` reads this at load.
 */
export function operatorTools(
    shared: Readonly<Record<'analyze_block_risk' | 'parcel_risk_trend', AssistantTool>>,
): Readonly<Record<OperatorToolName, AssistantTool>> {
    return {
        list_farm_tasks: listOwnTasks,
        propose_task_comment: prepareOwnTaskNote,
        list_blocks: listFields,
        analyze_block_risk: {
            ...shared.analyze_block_risk,
            // The farm's own takes any place, and would name a grain bin.
            run: async (ctx, args, access) => {
                const place = await getLocation(ctx, (args as { locationId: string }).locationId);
                if (place.kind !== 'FIELD') throw codedNotFound('LOCATION_NOT_FOUND', 'Location not found');
                return shared.analyze_block_risk.run(ctx, args, access);
            },
        },
        parcel_risk_trend: shared.parcel_risk_trend,
        open_screen: openOwnScreen,
    };
}
