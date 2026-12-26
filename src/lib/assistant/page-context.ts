/**
 * The page the person is looking at, as the assistant's question names it
 * (#3903): the page's TEMPLATE, its filters, and the one record it shows.
 *
 * The server refuses a question whose page it does not know, so anything this
 * cannot say in its shape is left out: the answer is then only less exact.
 */
import { PAGE_ROUTE_TEMPLATES } from '@/lib/assistant/generated/page-routes';

export interface AssistantPageContext {
    readonly route: string;
    readonly filters?: Readonly<Record<string, string>>;
    readonly selectedIds?: readonly string[];
}

const FILTER_KEY = /^[a-z][a-zA-Z0-9_]{0,32}$/;
const FILTER_VALUE = /^[A-Za-z0-9_,:.-]{1,64}$/;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_FILTERS = 16;
/** What a person typed in a search box is prose, and never goes along. */
const NEVER_SENT = new Set(['q', 'search']);

const isParameter = (segment: string) => segment.startsWith('[');

/** A page named in full wins over one that has a record in the same place. */
function templateOf(pathname: string): { template: string; ids: string[] } | null {
    const parts = pathname.split('/').filter(Boolean);
    let best: { template: string; ids: string[] } | null = null;
    for (const template of PAGE_ROUTE_TEMPLATES) {
        const wanted = template.split('/').filter(Boolean);
        if (wanted.length !== parts.length) continue;
        if (!wanted.every((segment, i) => isParameter(segment) || segment === parts[i])) continue;
        const ids = wanted.flatMap((segment, i) =>
            isParameter(segment) && segment !== '[tenantSlug]' ? [decodeURIComponent(parts[i])] : [],
        );
        if (best === null || ids.length < best.ids.length) best = { template, ids };
    }
    return best;
}

export function pageContextFor(pathname: string, search: string): AssistantPageContext | undefined {
    const page = templateOf(pathname);
    if (page === null) return undefined;
    const filters = Object.fromEntries(
        [...new URLSearchParams(search)]
            .filter(([key, value]) => !NEVER_SENT.has(key) && FILTER_KEY.test(key) && FILTER_VALUE.test(value))
            .slice(0, MAX_FILTERS),
    );
    const id = page.ids.at(-1);
    return {
        route: page.template,
        ...(Object.keys(filters).length > 0 ? { filters } : {}),
        ...(id !== undefined && RECORD_ID.test(id) ? { selectedIds: [id] } : {}),
    };
}
