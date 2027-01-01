/**
 * The lot window, from one lot to the next, on the REAL read hook.
 *
 * It stays mounted between lots, and the hook keeps its last answer by default.
 * So lot A's genealogy, name and movements were shown under lot B while B
 * loaded, and for good when B's read failed. A failed first read said that no
 * genealogy was recorded. In a recall each of these names the wrong lots.
 *
 * `inventory-client.test.tsx` mocks the hook, so it cannot see any of this.
 */
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';
import { SWRConfig } from 'swr';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { restoreViewport, setViewport } from './viewport';

let mockSearch = '';
jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(), replace: jest.fn(), back: jest.fn(), forward: jest.fn(), refresh: jest.fn(), prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/inventory',
    // One object per query, as the router gives.
    useSearchParams: () => {
        const query = mockSearch;
        return React.useMemo(() => new URLSearchParams(query), [query]);
    },
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (p: string) => `/api/t/acme${p}`;
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => (p: string) => `/t/acme${p}`,
        useTenantContext: () => ({ permissions: { canWrite: true } }),
        usePermissions: () => ({ reports: { export: true }, documents: { view: false, upload: false, manage: false } }),
    };
});
const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: jest.fn(),
    apiPatch: jest.fn(),
    apiDelete: jest.fn(),
    ApiClientError: class extends Error {},
}));

import { InventoryClient } from '@/app/t/[tenantSlug]/(app)/inventory/InventoryClient';
import { TraceEvidenceClient } from '@/app/t/[tenantSlug]/(app)/inventory/lots/[lotId]/trace/TraceEvidenceClient';

const lot = (id: string) => ({
    id: `lot-${id}`,
    lotCode: `LOT-${id}`,
    item: { id: `i-${id}`, name: `Product ${id}`, category: 'SEED' },
    unit: { id: 'u', symbol: 'kg' },
    location: null,
    quantityOnHand: 5,
    expiresAt: null,
    lowStock: false,
});
const traceNode = (id: string, code: string) => ({
    id, lotCode: code, item: { id: 'i', name: 'Seed', category: 'SEED' }, unitSymbol: 'kg', quantityOnHand: 1, fields: [],
});
const traceOf = (id: string) => ({
    root: traceNode(`lot-${id}`, `LOT-${id}`),
    ancestors: [],
    descendants: [traceNode(`d-${id}`, `HARVEST-OF-${id}`)],
    edges: [],
});
const page = (items: unknown[]) => ({ items, pageInfo: { nextCursor: null, hasNextPage: false } });
const movement = (id: string) => ({
    id: `m-${id}`, type: 'RECEIPT', quantityDelta: 5, unitSymbol: 'kg', occurredAt: '2026-05-01T00:00:00Z', reason: `movement of ${id}`, actor: null,
});

/** Paths that fail or never answer; anything else is served. */
let failing: Set<string>;
let pending: Set<string>;
/** Lot A's second page of movements, answered when the test says so. */
let laterPageOfA: ((page: unknown) => void) | null;

// One cache per test, kept across a rerender, as the app keeps one per session.
let cache: Map<string, never>;
let queryClient: QueryClient;
const provider = () => cache;
const ui = () => (
    <QueryClientProvider client={queryClient}>
        <SWRConfig value={{ provider }}>
            <TooltipProvider>
                <InventoryClient tenantSlug="acme" />
            </TooltipProvider>
        </SWRConfig>
    </QueryClientProvider>
);

beforeEach(() => {
    mockSearch = '';
    cache = new Map<string, never>();
    queryClient = new QueryClient();
    failing = new Set();
    pending = new Set();
    laterPageOfA = null;
    apiGet.mockImplementation(async (url: string) => {
        const path = url.replace('/api/t/acme', '').split('?')[0];
        if (pending.has(path)) return new Promise(() => undefined);
        if (failing.has(path)) throw new Error('offline');
        if (url.includes('/lot-A/ledger') && url.includes('cursor=')) {
            return new Promise((resolve) => { laterPageOfA = resolve; });
        }
        const own = /^\/inventory\/lots\/lot-(\w+)(\/\w+)?$/.exec(path);
        if (own) {
            if (own[2] === '/trace') return traceOf(own[1]);
            if (own[2] === '/ledger') {
                return { items: [movement(own[1])], pageInfo: { nextCursor: `c-${own[1]}`, hasNextPage: true } };
            }
            return { ...lot(own[1]), ledger: [] };
        }
        return path === '/inventory/lots' ? page([lot('A'), lot('B')]) : [];
    });
});
afterEach(restoreViewport);

const show = async (u: ReturnType<typeof userEvent.setup>) =>
    u.click(await screen.findByRole('button', { name: 'Show genealogy' }));
// One tap on a phone's card; a double click on a desktop row, whose single click selects.
const openFromList = async (u: ReturnType<typeof userEvent.setup>, code: string, viewport: 'mobile' | 'desktop') => {
    const cell = await screen.findByText(code);
    await (viewport === 'mobile' ? u.click(cell) : u.dblClick(cell));
};
const dialog = () => screen.getByRole('dialog');

describe.each(['mobile', 'desktop'] as const)('%s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    describe('lot window — a failed trace is not an empty one', () => {
        it('says the trace could not be loaded, and a retry loads it', async () => {
            const u = userEvent.setup({ pointerEventsCheck: 0 });
            failing.add('/inventory/lots/lot-A/trace');
            render(ui());
            await openFromList(u, 'LOT-A', viewport);
            await show(u);
            expect(await screen.findByText('The trace could not be loaded.')).toBeInTheDocument();
            expect(screen.queryByText('No genealogy recorded for this lot yet.')).toBeNull();

            failing.clear();
            await u.click(screen.getByRole('button', { name: 'Try again' }));
            expect(await screen.findByText('HARVEST-OF-A')).toBeInTheDocument();
            expect(screen.queryByText('The trace could not be loaded.')).toBeNull();
        });
    });

    describe('lot window — never another lot’s history', () => {
        it.each([
            ['still loading', () => pending, 'Loading genealogy…'],
            ['failed', () => failing, 'The trace could not be loaded.'],
        ])('lot B with its trace %s shows nothing of lot A', async (_state, set, said) => {
            const u = userEvent.setup({ pointerEventsCheck: 0 });
            set().add('/inventory/lots/lot-B/trace');
            render(ui());
            await openFromList(u, 'LOT-A', viewport);
            await show(u);
            expect(await screen.findByText('HARVEST-OF-A')).toBeInTheDocument();
            await u.click(within(dialog()).getAllByRole('button', { name: 'Close' })[0]);

            await openFromList(u, 'LOT-B', viewport);
            await show(u);
            expect(await screen.findByText(said)).toBeInTheDocument();
            expect(screen.queryByText('HARVEST-OF-A')).toBeNull();
            expect(within(dialog()).queryByText('LOT-A')).toBeNull();
        });

        it('a second scanned code opens its lot with the genealogy closed and nothing of the first', async () => {
            const u = userEvent.setup({ pointerEventsCheck: 0 });
            for (const p of ['', '/trace', '/ledger']) pending.add(`/inventory/lots/lot-B${p}`);
            mockSearch = 'lotId=lot-A';
            const { rerender } = render(ui());
            await show(u);
            expect(await screen.findByText('HARVEST-OF-A')).toBeInTheDocument();
            expect(await screen.findByText(/movement of A/)).toBeInTheDocument();

            mockSearch = 'lotId=lot-B';
            rerender(ui());
            await waitFor(() => expect(screen.queryByText('HARVEST-OF-A')).toBeNull());
            expect(screen.getByRole('button', { name: 'Show genealogy' })).toHaveAttribute('aria-expanded', 'false');
            // The name and the movements are B's to give, and B has not answered.
            expect(within(dialog()).queryByText(/Product A/)).toBeNull();
            expect(screen.queryByText(/movement of A/)).toBeNull();
        });
    });

    describe('lot window — a late page of movements', () => {
        it('lot A’s next page does not land under lot B, nor move B’s place in the list', async () => {
            const u = userEvent.setup({ pointerEventsCheck: 0 });
            mockSearch = 'lotId=lot-A';
            const { rerender } = render(ui());
            expect(await screen.findByText(/movement of A/)).toBeInTheDocument();
            await u.click(within(dialog()).getByRole('button', { name: 'Load more' }));
            await waitFor(() => expect(laterPageOfA).not.toBeNull());

            mockSearch = 'lotId=lot-B';
            rerender(ui());
            expect(await screen.findByText(/movement of B/)).toBeInTheDocument();
            await act(async () => laterPageOfA!(page([movement('A2')])));

            expect(screen.queryByText(/movement of A2/)).toBeNull();
            // A's page was its last; B still has more, from B's own place.
            await u.click(within(dialog()).getByRole('button', { name: 'Load more' }));
            expect(apiGet.mock.calls.at(-1)?.[0]).toMatch(/lot-B\/ledger.*cursor=c-B/);
        });
    });

    describe('full trace page — never another lot’s trace', () => {
        it('shows the error for lot B, not the trace of lot A', async () => {
            failing.add('/inventory/lots/lot-B/trace');
            const wrap = (id: string) => (
                <SWRConfig value={{ provider }}>
                    <TooltipProvider>
                        <TraceEvidenceClient tenantSlug="acme" lotId={id} />
                    </TooltipProvider>
                </SWRConfig>
            );
            const { rerender } = render(wrap('lot-A'));
            expect(await screen.findByText('HARVEST-OF-A')).toBeInTheDocument();
            rerender(wrap('lot-B'));
            expect(await screen.findByText('The trace could not be loaded.')).toBeInTheDocument();
            expect(screen.queryByText('HARVEST-OF-A')).toBeNull();
        });
    });
});
