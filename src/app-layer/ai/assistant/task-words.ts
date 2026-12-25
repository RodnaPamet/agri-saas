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
import type { Unresolved } from './place';

const CLOSEABLE: ReadonlySet<string> = new Set(ACTIVE_WORK_ITEM_STATUSES.filter((s) => s !== 'PENDING_REVIEW'));

export interface OneTask {
    readonly task: { readonly id: string; readonly title: string } | null;
    readonly unresolved: readonly Unresolved[];
}

/** The task open on the screen, when it can still be closed (#909). */
export async function openTaskById(ctx: RequestContext, id: string): Promise<OneTask> {
    const row = await getTask(ctx, id);
    return CLOSEABLE.has(row.status)
        ? { task: { id, title: row.title }, unresolved: [] }
        : { task: null, unresolved: [{ said: row.title, candidates: [] }] };
}

export async function resolveOpenTask(ctx: RequestContext, said: string): Promise<OneTask> {
    const { hits } = await getUnifiedSearch(ctx, said, { perTypeLimit: 20 });
    const open = hits
        .filter((hit) => hit.type === 'task' && CLOSEABLE.has(hit.badge ?? ''))
        .map((hit) => ({ id: hit.id, name: hit.title }));
    const named = matching(open, said);
    // A hit on the task's description still answers the words.
    const found = named.length > 0 ? named : open;
    const [only] = found;
    if (found.length === 1 && only) return { task: { id: only.id, title: only.name }, unresolved: [] };
    return { task: null, unresolved: [{ said, candidates: found.slice(0, 5).map((t) => t.name) }] };
}
