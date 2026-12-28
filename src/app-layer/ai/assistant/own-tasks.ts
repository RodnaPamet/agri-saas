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
import { listMyFarmTasks } from '@/app-layer/usecases/farm-task';
import { isDueIn, type TaskDue } from '@/lib/tasks/due-window';
import type { WorkItemStatus } from '@prisma/client';

export interface OwnTasksAsked {
    /** Absent: what is still to be done. */
    readonly status?: readonly WorkItemStatus[];
    readonly due?: TaskDue;
}

/** Soonest due first, as the screen shows them. */
export async function ownTasks(ctx: RequestContext, { status, due }: OwnTasksAsked = {}) {
    if (!ctx.userId) return [];
    const now = new Date();
    const rows = await listMyFarmTasks(ctx, {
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
