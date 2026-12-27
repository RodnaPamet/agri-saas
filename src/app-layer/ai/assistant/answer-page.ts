/**
 * The page an answer was read from, when the model named none (#4001).
 *
 * «Какво имаме за утре?» was answered from the task list in every measured run
 * and never offered «Задачи», though the prompt asks for it in so many words.
 * So it is decided here: what was read says which page shows the same.
 *
 * A BUTTON and never an opening by itself: the person asked a question, and the
 * conversation with its answer stays. It goes through `open_screen` like the
 * model's own, so the page, the farm's modules and what the app can open are
 * asked for there.
 *
 * @module app-layer/ai/assistant/answer-page
 */
import type { AiToolCall } from '@/app-layer/ai/provider/types';

export interface PageOfAnswer {
    readonly screen: string;
    readonly suggestion: true;
    readonly filters?: Readonly<Record<string, string>>;
}

const withFilters = (screen: string, filters: Record<string, string | undefined>): PageOfAnswer => {
    const said = Object.fromEntries(Object.entries(filters).filter((f): f is [string, string] => f[1] !== undefined));
    return { screen, suggestion: true, ...(Object.keys(said).length > 0 ? { filters: said } : {}) };
};

/**
 * The farm's own lists that have a page. NOT the listings in «Борса»: their
 * text is strangers', and after it nothing may follow that the person did not
 * ask for (`strangersText` in `tools.ts`).
 */
const PAGES: Readonly<Record<string, (args: Readonly<Record<string, unknown>>) => PageOfAnswer>> = {
    list_farm_tasks: ({ due }) => withFilters('tasks.open', { due: typeof due === 'string' ? due : undefined }),
};

/** The page of the FIRST such list: what the question was about, before anything read beside it. */
export function pageOfAnswer(calls: readonly Pick<AiToolCall, 'name' | 'arguments'>[]): PageOfAnswer | null {
    const read = calls.find((c) => Object.hasOwn(PAGES, c.name));
    if (!read) return null;
    let args: unknown;
    try {
        args = JSON.parse(read.arguments || '{}');
    } catch {
        return null;
    }
    return typeof args === 'object' && args !== null ? (PAGES[read.name]?.(args as Record<string, unknown>) ?? null) : null;
}
