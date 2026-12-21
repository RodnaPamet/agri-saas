/**
 * The task library (agri-saas #3656; owner, 2026-12-21): the 50 standard
 * tasks, most used first, each in both languages so the web and the phone
 * show the farmer's own. The farm's saved templates join them in a later
 * change; `own` is here now so a client written against this answer needs
 * nothing new when they arrive.
 */
import type { RequestContext } from '@/app-layer/types';
import { STANDARD_TASKS } from '@/lib/agriculture/standard-tasks';
import { translateFor } from '@/lib/i18n/server-messages';

export interface LibraryText {
    bg: string;
    en: string;
}

export interface StandardTaskView {
    key: string;
    rank: number;
    farmTaskType: string;
    operationType: string | null;
    title: LibraryText;
    description: LibraryText;
}

export interface TaskLibrary {
    standard: StandardTaskView[];
    own: never[];
}

async function both(key: string): Promise<LibraryText> {
    const [bg, en] = await Promise.all([translateFor('bg', key), translateFor('en', key)]);
    return { bg, en };
}

// The catalogue is static: built once per process.
let built: Promise<StandardTaskView[]> | null = null;

async function standardTasks(): Promise<StandardTaskView[]> {
    built ??= Promise.all(STANDARD_TASKS.map(async (task, index) => ({
        key: task.key,
        rank: index + 1,
        farmTaskType: task.farmTaskType,
        operationType: task.operationType,
        title: await both(`taskLibrary.standardTasks.${task.key}.title`),
        description: await both(`taskLibrary.standardTasks.${task.key}.description`),
    })));
    return built;
}

/** Every member reads the library; nothing in it is the farm's data yet. */
export async function getTaskLibrary(_ctx: RequestContext): Promise<TaskLibrary> {
    return { standard: await standardTasks(), own: [] };
}
