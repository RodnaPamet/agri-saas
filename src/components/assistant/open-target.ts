/**
 * Which pages an answer may offer to open (#3903).
 *
 * The server builds the addresses, never the model. They are still checked
 * here against the app's own list of pages, so that nothing on the stream can
 * send a person off this site or into another farm. What fails is not offered.
 */
import type { AssistantTurn } from './store';
import { templateOf } from './page-context';
import type { AssistantScreen } from './stream-client';

/**
 * A path of plain segments, and the filters as `URLSearchParams` writes them.
 * There is no dot, colon, backslash or `%` in a path the server builds, and
 * `//` would be another host.
 */
const ADDRESS = /^((?:\/[A-Za-z0-9_-]+)+)(\?[A-Za-z0-9*._+%&=-]+)?$/;

const FARM_PAGES = '/t/[tenantSlug]/';

export interface OpenablePage {
    readonly href: string;
    readonly label: string;
}

/** The address of a page of THIS farm, or outside every farm. Null for anything else. */
export function pageHref(address: string, tenantSlug: string, outsideFarm = false): string | null {
    const [, path, search = ''] = ADDRESS.exec(address) ?? [];
    if (path === undefined) return null;
    const pathname = outsideFarm ? path : `/t/${encodeURIComponent(tenantSlug)}${path}`;
    const template = templateOf(pathname.split('/'));
    if (template === undefined || template.startsWith(FARM_PAGES) === outsideFarm) return null;
    return pathname + search;
}

export function pageOfScreen(screen: AssistantScreen, tenantSlug: string): OpenablePage | null {
    const href = pageHref(screen.web, tenantSlug, screen.outsideFarm);
    return href === null ? null : { href, label: screen.label };
}

/** Every page an answer offers, each once: a screen and a link can be the same. */
export function pagesOf(
    { open, choices, links }: Pick<AssistantTurn['answer'], 'open' | 'choices' | 'links'>,
    tenantSlug: string,
): readonly OpenablePage[] {
    const pages = new Map<string, OpenablePage>();
    const offer = (page: OpenablePage | null): void => {
        if (page && !pages.has(page.href)) pages.set(page.href, page);
    };
    for (const screen of open ? [open, ...choices] : choices) offer(pageOfScreen(screen, tenantSlug));
    for (const { route, label } of links) {
        const href = pageHref(route, tenantSlug);
        offer(href === null ? null : { href, label });
    }
    return [...pages.values()];
}
