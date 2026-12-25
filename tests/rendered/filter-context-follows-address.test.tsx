/**
 * An open list follows the address (#3903).
 *
 * `useFilterContext` read the address once and then only on Back/Forward, so
 * a link to a filtered list did nothing while that list was already open.
 *
 * The router below behaves like Next's where it matters here: a navigation is
 * a transition that waits for the server, a newer one replaces one still on
 * its way, and `window.location` and `useSearchParams` change together, when
 * the navigation lands. A mock whose `replace` changes the address at once
 * could not show a list jumping back, because nothing would ever be on its
 * way.
 *
 * The list also has a tab in the address, written by `useUrlFilters`, as the
 * documents list does. Neither may drop what the other one asked for.
 *
 * Both viewports: the toolbar presents its filter box differently on each.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';

const PATH = '/t/acme/farm-tasks';

const mockReplace = jest.fn((url: string) => go(url));
const mockRouter = { push: jest.fn(), replace: mockReplace, prefetch: jest.fn() };
const mockSearchContext = React.createContext(new URLSearchParams());

jest.mock('next/navigation', () => ({
    useRouter: () => mockRouter,
    usePathname: () => '/t/acme/farm-tasks',
    useSearchParams: () => React.useContext(mockSearchContext),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

import { CheckCircle } from 'lucide-react';

import { FilterToolbar } from '@/components/filters/FilterToolbar';
import {
    createFilterDefs,
    FilterProvider,
    useFilterContext,
    useFilters,
    type UseFilterContextOptions,
} from '@/components/ui/filter';

import { useUrlFilters } from '@/lib/hooks/useUrlFilters';

import { restoreViewport, setViewport } from './viewport';

const { filters: defs, filterKeys } = createFilterDefs({
    status: {
        label: 'Status',
        icon: CheckCircle,
        multiple: true,
        options: [
            { value: 'OPEN', label: 'Open' },
            { value: 'DONE', label: 'Done' },
        ],
    },
});

// ── The router ──────────────────────────────────────────────────────

let setAddress: (next: string | Promise<string>) => void;
let onTheWay: Array<() => void> = [];

/** Start a navigation. It lands only when `land()` says the server answered. */
function go(url: string) {
    const search = url.includes('?') ? url.slice(url.indexOf('?')) : '';
    const answer = new Promise<string>((resolve) => onTheWay.push(() => resolve(search)));
    React.startTransition(() => setAddress(answer));
}

/** Let the server answer navigation `n`, or every one still waiting. */
async function land(n?: number) {
    await act(async () => {
        const waiting = n === undefined ? onTheWay : [onTheWay[n]];
        waiting.forEach((resolve) => resolve());
    });
}

function TestRouter({ start, children }: { start: string; children: React.ReactNode }) {
    const [address, setState] = React.useState<string | Promise<string>>(start);
    const search = typeof address === 'string' ? address : React.use(address);
    // Next writes history in an insertion effect: the new page has already
    // rendered once by the time the address bar changes.
    React.useInsertionEffect(() => {
        setAddress = setState;
        window.history.replaceState(null, '', `${PATH}${search}`);
    }, [search]);
    const params = React.useMemo(() => new URLSearchParams(search), [search]);
    return <mockSearchContext.Provider value={params}>{children}</mockSearchContext.Provider>;
}

// ── The list ────────────────────────────────────────────────────────

/** Every query the list would have asked the server for, in order. */
let queries: string[] = [];
let renders = 0;

function List() {
    const { state, search, toggle, setSearch, clearAll } = useFilters();
    const query = `status=${(state.status ?? []).join(',')} q=${search}`;
    React.useEffect(() => {
        queries.push(query);
    }, [query]);
    return (
        <>
            <output>{query}</output>
            <button type="button" onClick={() => toggle('status', 'OPEN')}>toggle-open</button>
            <button type="button" onClick={() => toggle('status', 'DONE')}>toggle-done</button>
            <button type="button" onClick={() => toggle('status', 'a,b')}>toggle-comma</button>
            <button type="button" onClick={() => setSearch('whe')}>type-whe</button>
            <button type="button" onClick={() => setSearch('wheat')}>type-wheat</button>
            <button type="button" onClick={clearAll}>clear</button>
        </>
    );
}

const TAB_KEYS = ['tab', 'view'];

function Tabs() {
    const { filters, setFilter, clearFilters } = useUrlFilters(TAB_KEYS);
    return (
        <>
            <p id="tabs">{`tab=${filters.tab ?? ''} view=${filters.view ?? ''}`}</p>
            <button type="button" onClick={() => setFilter('tab', 'archived')}>tab-archived</button>
            <button type="button" onClick={() => setFilter('view', 'gallery')}>view-gallery</button>
            <button type="button" onClick={clearFilters}>tab-clear</button>
        </>
    );
}

function Page({ options }: { options?: UseFilterContextOptions }) {
    const ctx = useFilterContext(defs, filterKeys, options);
    return (
        <FilterProvider value={ctx}>
            <List />
            <Tabs />
            <FilterToolbar filters={defs} searchId="probe" searchPlaceholder="Search…" />
        </FilterProvider>
    );
}

/** `leaving` is the page the address bar still shows while the list renders. */
function open(search = '', options?: UseFilterContextOptions, leaving = `${PATH}${search}`) {
    window.history.replaceState(null, '', leaving);
    return render(
        <TestRouter start={search}>
            <React.Profiler id="page" onRender={() => (renders += 1)}>
                <Page options={options} />
            </React.Profiler>
        </TestRouter>,
    );
}

const shown = () => document.querySelector('output')?.textContent;
const tabs = () => document.querySelector('#tabs')?.textContent;
/** Awaited, because the navigation it starts suspends until `land()`. */
const click = (name: string) =>
    act(async () => {
        fireEvent.click(screen.getByRole('button', { name }));
    });
/** What following a link does: a navigation nobody told the filters about. */
const follow = (url: string) => act(async () => go(url));

beforeEach(() => {
    onTheWay = [];
    queries = [];
    renders = 0;
    mockReplace.mockClear();
});
afterEach(restoreViewport);

describe.each(['mobile', 'desktop'] as const)('an open list follows the address — %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('filters by the address a link brings, without writing it back', async () => {
        open('?status=DONE');
        expect(shown()).toBe('status=DONE q=');

        await follow(`${PATH}?status=OPEN&q=wheat`);
        await land();

        expect(shown()).toBe('status=OPEN q=wheat');
        // One query for the first address and one for the second.
        expect(queries).toEqual(['status=DONE q=', 'status=OPEN q=wheat']);
        expect(mockReplace).not.toHaveBeenCalled();
    });

    it('a link with no filters clears them', async () => {
        open('?status=DONE&q=wheat');
        await follow(PATH);
        await land();
        expect(shown()).toBe('status= q=');
    });

    it('two quick filter changes never jump back when the first one lands late', async () => {
        open();
        await click('toggle-open');
        await click('toggle-done');
        expect(shown()).toBe('status=OPEN,DONE q=');

        await land(0);
        expect(shown()).toBe('status=OPEN,DONE q=');
        await land(1);
        expect(shown()).toBe('status=OPEN,DONE q=');
        expect(window.location.search).toBe('?status=OPEN%2CDONE');
        expect(queries).toEqual(['status= q=', 'status=OPEN q=', 'status=OPEN,DONE q=']);
        expect(mockReplace).toHaveBeenCalledTimes(2);
    });

    it('typing on while an earlier search is still landing keeps the later text', async () => {
        open();
        await click('type-whe');
        await land();
        await click('type-wheat');
        // The first search has landed and the second is on its way.
        expect(window.location.search).toBe('?q=whe');
        expect(shown()).toBe('status= q=wheat');
        await land();
        expect(shown()).toBe('status= q=wheat');
        expect(queries).toEqual(['status= q=', 'status= q=whe', 'status= q=wheat']);
    });

    it('a link followed while a filter change is on its way wins', async () => {
        open();
        await click('toggle-open');
        await follow(`${PATH}?status=DONE`);
        await land();
        expect(shown()).toBe('status=DONE q=');
    });

    it('a link back to an address the filters wrote themselves is still followed', async () => {
        open();
        await click('toggle-open');
        await land();
        await follow(PATH);
        await land();
        expect(shown()).toBe('status= q=');
        await follow(`${PATH}?status=OPEN`);
        await land();
        expect(shown()).toBe('status=OPEN q=');
    });

    it('on and off again leaves nothing behind to swallow the next link', async () => {
        open();
        await click('toggle-open');
        await click('toggle-open');
        await land();
        await follow(`${PATH}?status=OPEN`);
        await land();
        expect(shown()).toBe('status=OPEN q=');
    });

    it('another part of the address changing leaves the filters as they are', async () => {
        open();
        // A value with the separator in it cannot be read back from the address.
        await click('toggle-comma');
        await land();
        const before = queries.length;
        await follow(`${PATH}?status=a%2Cb&tab=map`);
        await land();
        await click('toggle-comma');
        expect(shown()).toBe('status= q=');
        expect(queries).toHaveLength(before + 1);
    });

    it('Back restores the filters at once, and a change made straight after it stays', async () => {
        open('?status=DONE');
        // The browser moves the address first and Next follows.
        await act(async () => {
            window.history.replaceState(null, '', `${PATH}?status=OPEN`);
            window.dispatchEvent(new PopStateEvent('popstate'));
            go(`${PATH}?status=OPEN`);
        });
        expect(shown()).toBe('status=OPEN q=');
        await click('toggle-done');
        await land(0);
        expect(shown()).toBe('status=OPEN,DONE q=');
        await land();
        expect(shown()).toBe('status=OPEN,DONE q=');
    });

    it.each([
        ['a filter', 'toggle-done', 'status=DONE q=', '?status=DONE&tab=archived'],
        ['a search', 'type-wheat', 'status= q=wheat', '?q=wheat&tab=archived'],
    ])('%s and then a tab, before the first has landed, are both kept', async (_, first, list, address) => {
        open();
        await click(first);
        await click('tab-archived');
        await land();
        expect(shown()).toBe(list);
        expect(tabs()).toBe('tab=archived view=');
        expect(window.location.search).toBe(address);
    });

    it('a tab and then a filter, before the first has landed, are both kept', async () => {
        open('?view=gallery');
        await click('tab-archived');
        await click('toggle-done');
        await land();
        expect(shown()).toBe('status=DONE q=');
        expect(tabs()).toBe('tab=archived view=gallery');
        expect(window.location.search).toBe('?view=gallery&tab=archived&status=DONE');
    });

    it('clearing the tab keeps a filter that has not landed yet', async () => {
        open('?tab=archived');
        await click('toggle-done');
        await click('tab-clear');
        await land();
        expect(shown()).toBe('status=DONE q=');
        expect(tabs()).toBe('tab= view=');
        expect(window.location.search).toBe('?status=DONE');
    });

    it('the tab follows a link too', async () => {
        open('?tab=archived&view=gallery');
        await follow(`${PATH}?status=DONE`);
        await land();
        expect(shown()).toBe('status=DONE q=');
        expect(tabs()).toBe('tab= view=');

        await follow(`${PATH}?status=DONE&tab=archived`);
        await land();
        expect(shown()).toBe('status=DONE q=');
        expect(tabs()).toBe('tab=archived view=');
        expect(mockReplace).not.toHaveBeenCalled();
    });

    it('a filter that landed does not come back after a link cleared it', async () => {
        open();
        await click('toggle-done');
        await land();
        await follow(PATH);
        await land();
        await click('tab-archived');
        await land();
        expect(shown()).toBe('status= q=');
        expect(window.location.search).toBe('?tab=archived');
    });

    it('a filter cancelled by Back does not come back with the next tab', async () => {
        open();
        await click('toggle-done');
        // Back to an entry with the same address, before the filter landed.
        await act(async () => {
            window.dispatchEvent(new PopStateEvent('popstate'));
            go(PATH);
        });
        await land();
        await click('tab-archived');
        await land();
        expect(shown()).toBe('status= q=');
        expect(window.location.search).toBe('?tab=archived');
    });

    it('a filter that never landed does not come back when the list is opened again', async () => {
        const first = open();
        await click('toggle-done');
        window.history.replaceState(null, '', '/t/acme/journal');
        first.unmount();

        open();
        await click('tab-archived');
        await land();
        expect(shown()).toBe('status= q=');
        expect(window.location.search).toBe('?tab=archived');
    });

    it('opening a list asks once and settles', async () => {
        open('?status=OPEN');
        await land();
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 300));
        });
        expect(queries).toEqual(['status=OPEN q=']);
        expect(mockReplace).not.toHaveBeenCalled();
        // The toolbar measures the screen after mounting; nothing keeps rendering.
        expect(renders).toBeLessThanOrEqual(3);
    });

    it('opened from another list, it starts with its own address and not the one being left', async () => {
        open('?status=OPEN', undefined, '/t/acme/journal?status=DONE&q=wheat');
        expect(shown()).toBe('status=OPEN q=');
        expect(queries).toEqual(['status=OPEN q=']);
    });

    it('a list that does not use the address ignores it', async () => {
        open('', { syncUrl: false });
        await follow(`${PATH}?status=OPEN&q=wheat`);
        await land();
        expect(shown()).toBe('status= q=');
    });

    it('the search box shows what the link searched for', async () => {
        open('?q=barley');
        await follow(`${PATH}?q=wheat`);
        await land();
        fireEvent.click(document.querySelector('[data-filter-trigger]') as HTMLElement);
        await waitFor(() => expect(document.querySelector('#probe input')).not.toBeNull());
        expect(document.querySelector<HTMLInputElement>('#probe input')?.value).toBe('wheat');
        // And opening it does not search for the old text again.
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 300));
        });
        expect(shown()).toBe('status= q=wheat');
        expect(mockReplace).not.toHaveBeenCalled();
    });
});
