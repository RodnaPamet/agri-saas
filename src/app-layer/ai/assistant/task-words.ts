/**
 * Which open task the person means by «помпата» (#3891).
 *
 * The search the app's own search box runs, narrowed to tasks that can still
 * be closed: one already finished or cancelled is no answer to «готово», and
 * one waiting for a review is closed by its reviewer. A word that fits two
 * tasks picks neither.
 */
import { ACTIVE_WORK_ITEM_STATUSES } from '@/app-layer/domain/work-item-status';
import type { RequestContext } from '@/app-layer/types';
import { getUnifiedSearch } from '@/app-layer/usecases/search';
import { getTask } from '@/app-layer/usecases/task';

import { matching } from './open-screen';
import { isConfinedOperator } from './operator-scope';
import { ownTasks } from './own-tasks';
import type { Unresolved } from './place';

const CLOSEABLE: ReadonlySet<string> = new Set(ACTIVE_WORK_ITEM_STATUSES.filter((s) => s !== 'PENDING_REVIEW'));

export interface OneTask {
    readonly task: { readonly id: string; readonly title: string } | null;
    readonly unresolved: readonly Unresolved[];
}

/** The task open on the screen, when it can still be closed (#909). */
export async function openTaskById(ctx: RequestContext, id: string): Promise<OneTask> {
    if (isConfinedOperator(ctx)) {
        // Somebody else's task answers as one that does not exist.
        const mine = (await ownTasks(ctx)).find((task) => task.id === id && CLOSEABLE.has(task.status));
        return { task: mine ? { id: mine.id, title: mine.title } : null, unresolved: [] };
    }
    const row = await getTask(ctx, id);
    return CLOSEABLE.has(row.status)
        ? { task: { id, title: row.title }, unresolved: [] }
        : { task: null, unresolved: [{ said: row.title, candidates: [] }] };
}

export async function resolveOpenTask(ctx: RequestContext, said: string): Promise<OneTask> {
    let found: { readonly id: string; readonly name: string }[];
    if (isConfinedOperator(ctx)) {
        // The search reads the whole farm's tasks; theirs are read by assignee.
        const mine = (await ownTasks(ctx)).filter((task) => CLOSEABLE.has(task.status));
        found = matching(mine.map((task) => ({ id: task.id, name: task.title })), said);
    } else {
        const { hits } = await getUnifiedSearch(ctx, said, { perTypeLimit: 20 });
        const open = hits
            .filter((hit) => hit.type === 'task' && CLOSEABLE.has(hit.badge ?? ''))
            .map((hit) => ({ id: hit.id, name: hit.title }));
        const named = matching(open, said);
        // A hit on the task's description still answers the words.
        found = named.length > 0 ? named : open;
    }
    const [only] = found;
    if (found.length === 1 && only) return { task: { id: only.id, title: only.name }, unresolved: [] };
    return { task: null, unresolved: [{ said, candidates: found.slice(0, 5).map((t) => t.name) }] };
}
