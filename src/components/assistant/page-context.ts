/**
 * The page a question is asked from, as the server takes it (#3903).
 *
 * The server refuses the WHOLE question for one value it does not accept, so
 * every value is tried against the server's own rules and left out when it
 * would be refused. Without a page the question still goes.
 */
import { OPEN_RECORD_ROUTES } from '@/app-layer/ai/assistant/open-record';
import {
    FILTER_VALUE,
    PARCEL_DETAIL_ROUTE,
    RECORD_ID,
    type PageContext,
} from '@/app-layer/schemas/assistant';
import { PAGE_ROUTE_TEMPLATES } from '@/lib/assistant/generated/page-routes';

/**
 * The filters worth telling. Never `q` (free text the person typed) and never
 * `assigneeUserId` (another person's id).
 */
export const SENT_FILTERS = [
    'type',
    'status',
    'crop',
    'due',
    'side',
    'region',
    'category',
    'commodity',
    'tab',
] as const;

/** The pages of ONE record the assistant can act on: «тази задача», «този парцел». */
const RECORD_ROUTES: ReadonlySet<string> = new Set([PARCEL_DETAIL_ROUTE, ...OPEN_RECORD_ROUTES]);

const isVariable = (segment: string): boolean => segment.startsWith('[');

/** Every template that fits, the one with fixed segments before variable ones first. */
export function templateOf(parts: readonly string[]): string | undefined {
    const fits = PAGE_ROUTE_TEMPLATES.map((template) => template.split('/')).filter(
        (segments) =>
            segments.length === parts.length
            && segments.every((segment, i) => (isVariable(segment) ? parts[i] !== '' : segment === parts[i])),
    );
    // `/assets/new` is the form, not the asset called «new».
    fits.sort((a, b) => {
        const i = a.findIndex((segment, at) => isVariable(segment) !== isVariable(b[at]));
        return i === -1 ? 0 : Number(isVariable(a[i])) - Number(isVariable(b[i]));
    });
    return fits[0]?.join('/');
}

export function pageContextOf(
    pathname: string,
    search: { get(name: string): string | null },
): PageContext | undefined {
    const parts = pathname.split('/');
    const route = templateOf(parts);
    if (route === undefined) return undefined;

    const filters: Record<string, string> = {};
    for (const key of SENT_FILTERS) {
        const value = FILTER_VALUE.safeParse(search.get(key));
        if (value.success) filters[key] = value.data;
    }
    const id = RECORD_ROUTES.has(route) ? RECORD_ID.safeParse(parts.at(-1)) : undefined;

    return {
        route,
        ...(Object.keys(filters).length > 0 ? { filters } : {}),
        ...(id?.success ? { selectedIds: [id.data] } : {}),
    };
}
