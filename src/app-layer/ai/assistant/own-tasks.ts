/**
 * The tasks assigned to THIS person, for the assistant of a machine operator
 * (agrent-ios#915).
 *
 * The read is «Моята работа»'s own (`listMyFarmTasks`), so the assistant and
 * the screen agree. It is then filtered by the assignee AGAIN: that usecase
 * takes the assignee as a filter a caller may widen, and here a widened filter
 * would tell one worker another's work.
 */
import type { RequestContext } from '@/app-layer/types';
import { TERMINAL_WORK_ITEM_STATUSES } from '@/app-layer/domain/work-item-status';
import { listMyFarmTasks } from '@/app-layer/usecases/farm-task';
import { listTasks } from '@/app-layer/usecases/task';
import { isDueIn, type TaskDue } from '@/lib/tasks/due-window';
import type { WorkItemStatus } from '@prisma/client';

export interface OwnTasksAsked {
    /** Absent: what is still to be done. */
    readonly status?: readonly WorkItemStatus[];
    readonly due?: TaskDue;
}

const DONE: ReadonlySet<string> = new Set(TERMINAL_WORK_ITEM_STATUSES);

/**
 * «Какво свърших?»: the last finished first. Not through the screen's queue,
 * which is ordered by the day a task was due and cut there, so that an old task
 * with no such day would stand before yesterday's, or push it out. A cancelled
 * one was never finished and comes after.
 */
async function finishedTasks(ctx: RequestContext, status: readonly WorkItemStatus[]) {
    const lists = await Promise.all(
        (['FARM_TASK', 'FIELD_OPERATION'] as const).map((type) =>
            listTasks(ctx, { assigneeUserId: [ctx.userId], status: [...status], type }, { take: 200 }),
        ),
    );
    const at = (day: Date | string | null) => (day === null ? 0 : new Date(day).getTime());
    return lists.flat().sort((a, b) => at(b.completedAt) - at(a.completedAt) || at(b.updatedAt) - at(a.updatedAt));
}

/** Soonest due first, as the screen shows them; finished ones, the last finished first. */
export async function ownTasks(ctx: RequestContext, { status, due }: OwnTasksAsked = {}) {
    if (!ctx.userId) return [];
    const now = new Date();
    const rows = status?.length && status.every((one) => DONE.has(one))
        ? await finishedTasks(ctx, status)
        : await listMyFarmTasks(ctx, {
              scope: 'mine',
              assigneeUserId: [ctx.userId],
              ...(status?.length ? { status: [...status] } : { openOnly: true }),
          });
    return rows.filter(
        (task) =>
            task.assigneeUserId === ctx.userId
            && (due === undefined || (task.dueAt !== null && isDueIn(due, new Date(task.dueAt), now))),
    );
}
