/**
 * `<InventoryClient>` — behavioural lock on the stock register.
 *
 * The page is the only surface that writes lots and stock movements, and the
 * parts that matter are invisible in a snapshot:
 *
 *   - a hand-rolled cursor accumulator (`useInventoryCursor`) that has to
 *     APPEND page 2 rather than replace page 1, and has to keep "Load more"
 *     alive when a page fetch fails;
 *   - one dual-mode product modal that must PATCH on edit and POST on create;
 *   - a movement form whose two modes hit two different endpoints with two
 *     different bodies, gated on two different rules;
 *   - a lot move that PATCHes position without touching quantity;
 *   - «Нова доставка», the one action that brings stock in: product, quantity,
 *     price and purchase in ONE keyed POST, never two writes that can half-fail;
 *   - a lot's price, which reads «без цена» until somebody types one;
 *   - `?lotId` deep-link entry, which is what the printed QR codes rely on.
 *
 * Every `it()` below names the production break it catches.
 */
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as React from 'react';
import { axe } from 'jest-axe';
import { TooltipProvider } from '@/components/ui/tooltip';
import { restoreViewport, setViewport } from './viewport';

let searchParams = new URLSearchParams();
jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(),
        replace: jest.fn(),
        back: jest.fn(),
        forward: jest.fn(),
        refresh: jest.fn(),
        prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/inventory',
    useSearchParams: () => searchParams,
    useParams: () => ({ tenantSlug: 'acme' }),
}));

// The modules this farm has. GRAIN is the one that carries «Разходи».
let availableModules: string[] | undefined;
jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (p: string) => `/api/t/acme${p}`;
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => (p: string) => `/t/acme${p}`,
        useTenantContext: () => ({ availableModules, permissions: { canWrite: true } }),
        // The lot's files have a suite of their own (inventory-lot-documents).
        usePermissions: () => ({ documents: { view: false, upload: false, manage: false } }),
    };
});

const invalidateQueries = jest.fn();
jest.mock('@tanstack/react-query', () => ({
    ...jest.requireActual('@tanstack/react-query'),
    useQueryClient: () => ({ invalidateQueries }),
}));

const apiGet = jest.fn();
const apiPost = jest.fn();
const apiPatch = jest.fn();
jest.mock('@/lib/api-client', () => ({
    // The error class and what reads it are the real ones: which sentence a
    // failed save gets is decided by them.
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (...a: unknown[]) => apiGet(...a),
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiPatch: (...a: unknown[]) => apiPatch(...a),
    apiDelete: jest.fn(),
}));

// ─── SWR fixtures (per-key, with distinct mutate spies) ──────────────

type Any = Record<string, unknown>;
let lotPage: Any | undefined;
let lotsAsked = '';
let itemsData: Any[] | undefined;
let lotDetailData: Any | undefined;
let traceData: Any | undefined;
// The product-edit modal mirrors the cost register for that product.
let costPanelData: Any | undefined;
let traceLoading = false;
// «Преброяване»: what the count route answers. The page asks only when it may.
let stockCount: Any | undefined;
const mutateLots = jest.fn(async () => undefined);
const mutateItems = jest.fn(async () => undefined);
const mutateLot = jest.fn(async () => undefined);
const mutateCount = jest.fn(async () => undefined);

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        if (key === null) return { data: undefined, isLoading: false, mutate: jest.fn() };
        if (key.includes('/trace')) {
            return { data: traceData, isLoading: traceLoading, mutate: jest.fn() };
        }
        if (key.startsWith('/inventory/lots?')) {
            lotsAsked = key;
            return { data: lotPage, isLoading: false, mutate: mutateLots };
        }
        if (key.startsWith('/inventory/lots/')) {
            return { data: lotDetailData, isLoading: false, mutate: mutateLot };
        }
        if (key === '/items') return { data: itemsData, isLoading: false, mutate: mutateItems };
        if (key === '/inventory/count') return { data: stockCount, isLoading: false, mutate: mutateCount };
        if (key === '/units') {
            return {
                data: [
                    { id: 'u-l', key: 'l', name: 'Litre', symbol: 'L', measure: 'VOLUME' },
                    { id: 'u-kg', key: 'kg', name: 'Kilogram', symbol: 'kg', measure: 'WEIGHT' },
                    { id: 'u-t', key: 't', name: 'Tonne', symbol: 't', measure: 'WEIGHT' },
                    { id: 'u-pct', key: 'pct', name: 'Percent', symbol: '%', measure: 'OTHER' },
                ],
                isLoading: false,
                mutate: jest.fn(),
            };
        }
        if (key.startsWith('/locations')) {
            return {
                data: [
                    { id: 'bin-1', name: 'Silo 1', kind: 'BIN' },
                    { id: 'bin-2', name: 'Silo 2', kind: 'BIN' },
                ],
                isLoading: false,
                mutate: jest.fn(),
            };
        }
        if (key.startsWith('/grain/costs?')) {
            return { data: costPanelData, isLoading: false, mutate: jest.fn() };
        }
        return { data: undefined, isLoading: false, mutate: jest.fn() };
    },
}));

import { InventoryClient } from '@/app/t/[tenantSlug]/(app)/inventory/InventoryClient';
import { API_OFFLINE_CODE, API_TIMEOUT_CODE, ApiClientError } from '@/lib/api-client';

// ─── Fixtures ────────────────────────────────────────────────────────

const LOT_A = {
    id: 'lot-a',
    lotCode: 'BATCH-A',
    item: { id: 'item-1', name: 'Roundup', category: 'PESTICIDE' },
    unit: { id: 'u-l', symbol: 'L' },
    location: { id: 'bin-1', name: 'Silo 1' },
    quantityOnHand: 40,
    unitCostAmount: 12.5,
    expiresAt: '2027-04-01T00:00:00.000Z',
    lowStock: true,
};
const LOT_B = {
    id: 'lot-b',
    lotCode: 'BATCH-B',
    item: { id: 'item-1', name: 'Roundup', category: 'PESTICIDE' },
    unit: { id: 'u-l', symbol: 'L' },
    location: null,
    quantityOnHand: 900,
    unitCostAmount: null,
    expiresAt: null,
    lowStock: false,
};

const LOT_DETAIL = {
    ...LOT_A,
    supplier: null,
    ledger: [],
};

const ROUNDUP = {
    id: 'item-1',
    name: 'Roundup',
    category: 'PESTICIDE',
    defaultUnit: { id: 'u-l', key: 'l', symbol: 'L', measure: 'VOLUME' },
};
const NITRATE = {
    id: 'item-2',
    name: 'Ammonium nitrate',
    category: 'FERTILIZER',
    defaultUnit: { id: 'u-kg', key: 'kg', symbol: 'kg', measure: 'WEIGHT' },
};

const ITEM_DETAIL = {
    id: 'item-1',
    name: 'Roundup',
    category: 'PESTICIDE',
    defaultUnitId: 'u-l',
    sku: null,
    reorderLevel: 5,
    quarantinePeriodDays: 30,
    activeIngredient: 'glyphosate 480 g/L',
    pppRegistrationNo: 'PPP-1',
};

const page = (items: unknown[], nextCursor: string | null = null) => ({
    items,
    pageInfo: { nextCursor, hasNextPage: nextCursor != null },
});

const user = () => userEvent.setup({ delay: null, pointerEventsCheck: 0 });

// ─── Viewport practice ────────────────────────────────────────────────
//
// The default jsdom viewport reads as a PHONE, so the desktop
// `<DataTable>` branch is unreachable unless a test says otherwise. The
// mechanism (and why the phone default is the right one for this
// product) is documented in `./viewport`, which also carries the
// executing test for the helper itself.
afterEach(restoreViewport);

const pageElement = (canCount = false) => (
    <TooltipProvider>
        <main>
            <InventoryClient tenantSlug="acme" canCount={canCount} />
        </main>
    </TooltipProvider>
);

function renderPage(canCount = false) {
    return render(pageElement(canCount));
}

/** Resolve a Combobox trigger by its FormField label (aria-label is not forwarded). */
function comboboxFor(label: string, root: ParentNode = document): HTMLElement {
    const field = Array.from(
        root.querySelectorAll<HTMLElement>('[data-form-field="true"]'),
    ).find(
        (el) => el.querySelector('label')?.textContent?.replace(/\*/g, '').trim() === label,
    );
    if (!field) throw new Error(`No form field labelled "${label}"`);
    const trigger = field.querySelector<HTMLElement>('[role="combobox"]');
    if (!trigger) throw new Error(`Form field "${label}" has no combobox trigger`);
    return trigger;
}

async function pick(u: ReturnType<typeof user>, label: string, option: string | RegExp) {
    await u.click(comboboxFor(label));
    await u.click(await screen.findByRole('option', { name: option }));
}

/** Open the lot-detail modal by clicking its row in the lots table. */
async function openLot(u: ReturnType<typeof user>, lotCode: string) {
    await u.click(screen.getByText(lotCode));
    await waitFor(() => expect(document.getElementById('movement-form')).not.toBeNull());
}

beforeEach(() => {
    jest.clearAllMocks();
    searchParams = new URLSearchParams();
    lotPage = page([LOT_A, LOT_B]);
    availableModules = undefined;
    itemsData = [ROUNDUP, NITRATE];
    lotDetailData = LOT_DETAIL;
    traceData = undefined;
    traceLoading = false;
    costPanelData = {
        rows: [
            {
                id: 'ce-1',
                category: 'PESTICIDE',
                amount: 120,
                currency: 'BGN',
                incurredOn: '2026-03-01T00:00:00.000Z',
                supplier: 'Agrimarket',
                invoiceFileId: null,
            },
        ],
    };
    apiGet.mockImplementation(async (url: string) => {
        if (url.includes('/ledger')) return page([]);
        if (url.includes('/items/')) return ITEM_DETAIL;
        if (url.includes('/inventory/lots?')) return page([]);
        throw new Error(`unexpected GET ${url}`);
    });
    apiPost.mockResolvedValue({});
    apiPatch.mockResolvedValue({});
});

// ─── Lot table ───────────────────────────────────────────────────────

describe('InventoryClient — lot table', () => {
    it('badges only the lots that are actually low, and dashes the blanks (desktop)', async () => {
        // Break: dropping the `row.original.lowStock &&` guard paints "Low"
        // on every lot, and rendering `expiresAt`/`location` unguarded prints
        // "null" for a lot with no expiry or no bin.
        setViewport('desktop');
        renderPage();
        await waitFor(() => expect(screen.getByText('BATCH-A')).toBeInTheDocument());

        expect(screen.getAllByText('Low')).toHaveLength(1);
        const rowB = screen.getByText('BATCH-B').closest('tr')!;
        expect(rowB).not.toBeNull();
        expect(within(rowB).queryByText('Low')).toBeNull();
        expect(within(rowB).getAllByText('—')).toHaveLength(2); // expiry + location
    });

    it('prints the price of a lot, and says "no price" instead of a zero', async () => {
        // Break: `unitCostAmount ?? 0` turns "nobody typed a price" into "it was
        // free", which is a number a farmer would add up.
        setViewport('desktop');
        renderPage();
        const rowA = (await screen.findByText('BATCH-A')).closest('tr')!;
        const rowB = screen.getByText('BATCH-B').closest('tr')!;
        expect(within(rowA).getByText('€12.50/L')).toBeInTheDocument();
        expect(within(rowB).getByText('no price')).toBeInTheDocument();
    });

    it('swaps the table for cards on a phone, keeping the on-hand + Low pill', async () => {
        // Break: dropping `mobileFallback="card"` (or the per-column
        // `meta.mobileCard` slots) leaves the field operator scrolling a
        // five-column table sideways on a 375px screen. This is the branch
        // the app actually ships to the people who use it most — pinned
        // explicitly rather than inherited from the jsdom default, so the
        // test keeps testing a phone if that default ever changes.
        setViewport('mobile');
        renderPage();
        await waitFor(() => expect(screen.getByText('BATCH-A')).toBeInTheDocument());

        expect(document.querySelector('table')).toBeNull();
        expect(screen.getAllByText('Low')).toHaveLength(1);
        // The key/value meta rows carry their column headers as labels.
        expect(screen.getAllByText('On hand').length).toBeGreaterThan(0);
    });

    it('shows the empty state, not a blank table, for a tenant with no lots', async () => {
        // Break: an empty-state regression leaves a brand-new tenant with no
        // route into the first delivery.
        lotPage = page([]);
        renderPage();
        expect(await screen.findByText('No stock yet')).toBeInTheDocument();
        // Header, empty state and the phone's round button all open it.
        expect(screen.getAllByRole('button', { name: 'New delivery' })).toHaveLength(3);
    });
});

// ─── Cursor accumulator ──────────────────────────────────────────────

describe('InventoryClient — "Load more" accumulator', () => {
    it('appends page 2 instead of replacing page 1', async () => {
        // Break: `setRows(page.items)` in `loadMore` drops every row already
        // on screen — the table appears to shrink as the operator pages.
        const u = user();
        lotPage = page([LOT_A], 'cursor-1');
        apiGet.mockImplementation(async (url: string) => {
            if (url.includes('/inventory/lots?')) return page([LOT_B]);
            if (url.includes('/ledger')) return page([]);
            throw new Error(`unexpected GET ${url}`);
        });
        renderPage();
        await waitFor(() => expect(screen.getByText('BATCH-A')).toBeInTheDocument());

        await u.click(screen.getByRole('button', { name: 'Load more' }));

        await waitFor(() => expect(screen.getByText('BATCH-B')).toBeInTheDocument());
        expect(screen.getByText('BATCH-A')).toBeInTheDocument();
        expect(apiGet.mock.calls[0][0]).toBe(
            '/api/t/acme/inventory/lots?limit=50&cursor=cursor-1',
        );
        // page 2 carried no cursor → the affordance retires.
        await waitFor(() =>
            expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull(),
        );
    });

    it('keeps "Load more" on screen when the page fetch fails', async () => {
        // Break: clearing `hasMore` in the catch (or letting the rejection
        // escape) strands the operator on page 1 after one flaky read, with
        // no way to retry.
        const u = user();
        lotPage = page([LOT_A], 'cursor-1');
        apiGet.mockImplementation(async (url: string) => {
            if (url.includes('/inventory/lots?')) throw new Error('offline');
            if (url.includes('/ledger')) return page([]);
            throw new Error(`unexpected GET ${url}`);
        });
        renderPage();
        await u.click(await screen.findByRole('button', { name: 'Load more' }));

        await waitFor(() => expect(apiGet).toHaveBeenCalled());
        expect(screen.getByRole('button', { name: 'Load more' })).toBeInTheDocument();
        expect(screen.getByText('BATCH-A')).toBeInTheDocument();
    });

    it('hides "Load more" when the first page is already the last', async () => {
        // Break: rendering the button off `rows.length` instead of
        // `hasNextPage` offers a page that does not exist.
        renderPage();
        await waitFor(() => expect(screen.getByText('BATCH-A')).toBeInTheDocument());
        expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    });
});

// ─── Deep link ───────────────────────────────────────────────────────

describe('InventoryClient — QR deep link', () => {
    it('opens the lot detail straight from ?lotId', async () => {
        // Break: dropping the mount effect makes every printed QR code land
        // on a plain inventory list — the operator has to hunt for the lot.
        searchParams = new URLSearchParams('lotId=lot-a');
        renderPage();
        await waitFor(() => expect(document.getElementById('movement-form')).not.toBeNull());
        expect(screen.getByText('Roundup — BATCH-A')).toBeInTheDocument();
        // The ledger for the deep-linked lot is fetched, not left stale.
        await waitFor(() =>
            expect(apiGet).toHaveBeenCalledWith(
                '/api/t/acme/inventory/lots/lot-a/ledger?limit=50',
            ),
        );
    });

    it('shows one product\'s lots from ?itemId, says so, and leads back to all (#3927)', async () => {
        lotPage = { items: [], pageInfo: { nextCursor: null, hasNextPage: false } };
        itemsData = [{ id: 'it-9', name: 'Синтетична селитра', category: 'FERTILIZER' }];
        searchParams = new URLSearchParams('itemId=it-9');
        render(<InventoryClient tenantSlug="acme" canCount={false} />);
        expect(lotsAsked).toBe('/inventory/lots?limit=50&itemId=it-9');
        const said = await screen.findByTestId('inventory-one-product');
        expect(said).toHaveTextContent('Синтетична селитра');
        expect(within(said).getByRole('link')).toHaveAttribute('href', '/t/acme/inventory');
    });

    it('stays on the list when there is no ?lotId', async () => {
        renderPage();
        await waitFor(() => expect(screen.getByText('BATCH-A')).toBeInTheDocument());
        expect(document.getElementById('movement-form')).toBeNull();
    });
});

// ─── Product modal (dual mode) ───────────────────────────────────────

describe('InventoryClient — product modal', () => {
    it('keeps create disabled until a name AND a unit are chosen', async () => {
        // Break: dropping either conjunct posts a product the API rejects.
        //
        // The form DEFAULTS to PESTICIDE, which since #1078 also requires a
        // registration number and a quarantine period — so this walks the
        // category to FERTILIZER to test the name/unit conjunction on its
        // own. The pesticide rule has its own test below.
        const u = user();
        renderPage();
        await u.click(screen.getAllByRole('button', { name: 'New product' })[0]);

        const submit = await screen.findByRole('button', { name: 'Create product' });
        expect(submit).toBeDisabled();

        await pick(u, 'Category', /Fertilizer/);
        fireEvent.change(screen.getByPlaceholderText('e.g. Roundup PowerMAX'), {
            target: { value: 'Urea' },
        });
        expect(submit).toBeDisabled(); // unit still unset

        await pick(u, 'Default unit', /Litre/);
        await waitFor(() => expect(submit).not.toBeDisabled());
    });

    it('keeps create disabled for a PESTICIDE until the regulatory fields are given', async () => {
        // Mirrors `assertPesticideIsFilable` on the server (#1078). Both
        // fields print in the ДНЕВНИК — the quarantine period fills column 8
        // and the earliest-harvest date in column 9 — so a pesticide without
        // them cannot produce a complete register.
        //
        // The server is the guarantee; this only stops the first-party form
        // sending a request it knows will be refused. Break it and the
        // operator gets a server sentence instead of a disabled button.
        const u = user();
        renderPage();
        await u.click(screen.getAllByRole('button', { name: 'New product' })[0]);

        const submit = await screen.findByRole('button', { name: 'Create product' });
        // Category already defaults to PESTICIDE.
        fireEvent.change(screen.getByPlaceholderText('e.g. Roundup PowerMAX'), {
            target: { value: 'Karate Zeon 5 CS' },
        });
        await pick(u, 'Default unit', /Litre/);
        expect(submit).toBeDisabled(); // name + unit are not enough here

        fireEvent.change(screen.getByLabelText(/registration/i), {
            target: { value: '01234-ПРЗ' },
        });
        expect(submit).toBeDisabled(); // quarantine period still missing

        fireEvent.change(screen.getByLabelText(/^quarantine/i), { target: { value: '21' } });
        await waitFor(() => expect(submit).not.toBeDisabled());
    });

    it('POSTs a new product with the untouched optional fields as null', async () => {
        // Break: sending `''` (or `0`) for a blank reorder level makes every
        // new product look permanently low-stock.
        const u = user();
        renderPage();
        await u.click(screen.getAllByRole('button', { name: 'New product' })[0]);
        fireEvent.change(screen.getByPlaceholderText('e.g. Roundup PowerMAX'), {
            target: { value: 'Urea' },
        });
        await pick(u, 'Category', /Fertilizer/);
        await pick(u, 'Default unit', /Litre/);
        await u.click(screen.getByRole('button', { name: 'Create product' }));

        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        const [url, body] = apiPost.mock.calls[0];
        expect(url).toBe('/api/t/acme/items');
        expect(body).toEqual({
            // FERTILIZER, not the form's PESTICIDE default: for a pesticide
            // these fields are no longer optional, so testing "untouched
            // optional fields serialise as null" against one would be
            // testing a state the product can no longer be in. Urea is a
            // fertiliser anyway.
            name: 'Urea',
            category: 'FERTILIZER',
            defaultUnitId: 'u-l',
            reorderLevel: null,
            quarantinePeriodDays: null,
            activeIngredient: null,
            pppRegistrationNo: null,
        });
        expect(apiPatch).not.toHaveBeenCalled();
        expect(mutateItems).toHaveBeenCalled();
    });

    it('prefills from GET /items/{id} and PATCHes on edit', async () => {
        // Break: leaving `editItemId` null (or always calling apiPost) turns
        // every product edit into a duplicate product.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Edit product' }));

        await waitFor(() =>
            expect(screen.getByPlaceholderText('e.g. Roundup PowerMAX')).toHaveValue('Roundup'),
        );
        expect(apiGet).toHaveBeenCalledWith('/api/t/acme/items/item-1');

        // The cost mirror is mounted and scoped to THIS product. Break:
        // dropping the `editItemId ?` gate mounts it for a brand-new
        // product too, filtering on an id that does not exist yet.
        expect(screen.getByText('Costs for this product')).toBeInTheDocument();
        expect(screen.getByText('120 BGN')).toBeInTheDocument();
        expect(screen.getByPlaceholderText('e.g. 5')).toHaveValue('5');
        expect(screen.getByPlaceholderText('e.g. 30')).toHaveValue('30');
        expect(screen.getByPlaceholderText('e.g. glyphosate 480 g/L')).toHaveValue(
            'glyphosate 480 g/L',
        );

        await u.click(screen.getByRole('button', { name: 'Save product' }));
        await waitFor(() => expect(apiPatch).toHaveBeenCalled());
        expect(apiPatch.mock.calls[0][0]).toBe('/api/t/acme/items/item-1');
        expect(apiPatch.mock.calls[0][1]).toMatchObject({ reorderLevel: 5, name: 'Roundup' });
        expect(apiPost).not.toHaveBeenCalled();
        // An edit changes the name + the Low badge on the lots table, so the
        // list read is revalidated too — not just the /items catalogue.
        // Break: dropping the `if (editItemId) await mutate()` leaves a
        // renamed product (and a stale Low pill) on the table until reload.
        await waitFor(() => expect(mutateItems).toHaveBeenCalled());
        expect(mutateLots).toHaveBeenCalled();
    });

    it('shows why the server refused an edit, and keeps the form open', async () => {
        // Break: swallowing the refusal closes the modal on a unit that did not
        // change. The unit of a product with lots is refused by the server, and
        // its sentence is the only place the farmer is told why.
        const u = user();
        const reason = 'Този продукт вече има партиди в склада.';
        apiPatch.mockRejectedValueOnce(new Error(reason));
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Edit product' }));
        await waitFor(() =>
            expect(screen.getByPlaceholderText('e.g. Roundup PowerMAX')).toHaveValue('Roundup'),
        );
        await u.click(screen.getByRole('button', { name: 'Save product' }));

        // Inside the product dialog itself: the lot sheet behind it shares the
        // page's error state and shows the sentence too.
        await waitFor(() => {
            const save = screen.getByRole('button', { name: 'Save product' });
            const dialog = save.closest<HTMLElement>('[role="dialog"]');
            expect(dialog).not.toBeNull();
            expect(within(dialog as HTMLElement).getByRole('alert')).toHaveTextContent(reason);
        });
        expect(mutateItems).not.toHaveBeenCalled();
    });

    it('surfaces a failed product load instead of opening a blank edit form', async () => {
        // Break: opening the modal regardless leaves the operator editing an
        // empty form that would overwrite the product with blanks.
        const u = user();
        apiGet.mockImplementation(async (url: string) => {
            if (url.includes('/items/')) throw new Error('Product not found');
            if (url.includes('/ledger')) return page([]);
            throw new Error(`unexpected GET ${url}`);
        });
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Edit product' }));

        expect(await screen.findByText('Product not found')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Save product' })).toBeNull();
    });

    it('starts the create form clean after an edit', async () => {
        // Break: not calling `resetProductForm` in `openNewProduct` reopens
        // the modal in edit mode — "New product" would then PATCH the last
        // edited item.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Edit product' }));
        await waitFor(() =>
            expect(screen.getByPlaceholderText('e.g. Roundup PowerMAX')).toHaveValue('Roundup'),
        );
        await u.click(screen.getByRole('button', { name: 'Cancel' }));

        // Close the LOT modal before reaching for a page-level control.
        //
        // This test used to click «New product» with the lot modal still open,
        // and it passed on @radix-ui/react-dialog 1.3.1 only because that
        // version UN-HID the page when the nested product modal closed — even
        // though the lot modal was still open and should have kept it hidden.
        // 1.3.2+ keeps it hidden, which is correct, and the query then finds
        // nothing: measured on the whole Radix group at 1.3.4, the roles dump
        // contains ONLY the open lot dialog.
        //
        // So the old shape asserted against an over-restore, and the fix is to
        // model what a person actually does — the page's «New product» button
        // is unreachable behind a modal for a screen-reader user too.
        //
        // Through the modal's own «Close» control, scoped to the dialog.
        // `{Escape}` was the first attempt and does NOT close it at 1.3.4 —
        // the dialog stays `data-state="open"` — while the footer «Close»
        // button is right there in the DOM on the phone branch these tests
        // render. (`<Modal>`'s FLOATING close button is the desktop-only one;
        // this is not that.)
        await u.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

        await u.click(screen.getAllByRole('button', { name: 'New product' })[0]);
        await waitFor(() =>
            expect(screen.getByPlaceholderText('e.g. Roundup PowerMAX')).toHaveValue(''),
        );
        expect(screen.getByRole('button', { name: 'Create product' })).toBeInTheDocument();
    });
});

// ─── New delivery ────────────────────────────────────────────────────

const RECEIPT_ANSWER = {
    item: {
        id: 'item-2',
        name: 'Ammonium nitrate',
        category: 'FERTILIZER',
        unit: { id: 'u-kg', key: 'kg', symbol: 'kg' },
        created: false,
    },
    lot: { id: 'lot-n', lotCode: '2027-04-01-1', quantity: 100, unitCostAmount: 0.8 },
    onHandBefore: 120,
    onHandAfter: 220,
    costEntryId: 'ce-9',
};

const type = (label: RegExp | string, value: string) =>
    fireEvent.change(screen.getByLabelText(label), { target: { value } });

const openDelivery = async (u: ReturnType<typeof user>) => {
    await u.click(screen.getAllByRole('button', { name: 'New delivery' })[0]);
    return screen.findByRole('button', { name: 'Save delivery' });
};

const postedBody = () => apiPost.mock.calls[0][1] as Any;

describe('InventoryClient — new delivery', () => {
    beforeEach(() => apiPost.mockResolvedValue(RECEIPT_ANSWER));

    it('needs only a product and a quantity, and sends nothing the farmer did not type', async () => {
        // Break: a blank price sent as 0 books free fertiliser; a blank lot code
        // sent as '' is refused by the server, which is meant to give one.
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        expect(save).toBeDisabled();

        await pick(u, 'Product', 'Ammonium nitrate');
        expect(save).toBeDisabled(); // no quantity yet
        type(/^Quantity/, '100');
        await waitFor(() => expect(save).not.toBeDisabled());
        await u.click(save);

        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
        expect(apiPost.mock.calls[0][0]).toBe('/api/t/acme/inventory/receipts');
        expect(postedBody()).toEqual({ itemId: 'item-2', quantity: 100, unitId: 'u-kg' });
        expect(apiPost.mock.calls[0][3].headers['Idempotency-Key']).toEqual(expect.any(String));
        expect(mutateLots).toHaveBeenCalled();
        expect(mutateItems).toHaveBeenCalled();
    });

    it('says what the stock was and what it is now', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        type(/^Price/, '0.8');
        await u.click(save);

        const notice = await screen.findByTestId('delivery-saved');
        expect(notice).toHaveTextContent('Ammonium nitrate');
        expect(notice).toHaveTextContent('120 → 220 kg');
        expect(notice).toHaveTextContent('2027-04-01-1');
        expect(notice).toHaveTextContent('The purchase is in “Costs”.');
        // The dialog is gone; a cost list opened seconds ago must not stay stale.
        await waitFor(() =>
            expect(screen.queryByRole('button', { name: 'Save delivery' })).toBeNull(),
        );
        expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['grain-costs', 'acme'] });
    });

    it('offers only units of the same measure as the product', async () => {
        // Break: litres for a product kept in kilograms is a 400 the form could
        // have prevented, and "%" is not a quantity of anything.
        const u = user();
        renderPage();
        await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        await u.click(comboboxFor('Unit'));
        expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([
            'kg',
            't',
        ]);
        await u.click(screen.getByRole('option', { name: 't' }));
        type(/^Quantity/, '1,5');
        await u.click(screen.getByRole('button', { name: 'Save delivery' }));
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        // A Bulgarian keyboard types a comma.
        expect(postedBody()).toMatchObject({ quantity: 1.5, unitId: 'u-t' });
    });

    it('sends the price as typed — per unit or for all of it — and books the purchase', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        type(/^Price/, '80');
        expect(screen.getByText('Total: €8,000.00')).toBeInTheDocument();
        await u.click(screen.getByRole('radio', { name: 'for all' }));
        expect(screen.getByText('That is €0.80/kg')).toBeInTheDocument();
        type('Supplier', 'Sample supplier');
        await u.click(save);

        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(postedBody()).toEqual({
            itemId: 'item-2',
            quantity: 100,
            unitId: 'u-kg',
            totalCostAmount: 80,
            supplier: 'Sample supplier',
            recordPurchase: true,
        });
    });

    it('asks about “Costs” only when there is a price to record', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        const box = () => screen.queryByRole('checkbox', { name: 'Record it in “Costs” too' });
        expect(box()).toBeNull();
        type(/^Price/, '0'); // free: nothing was paid
        expect(box()).toBeNull();
        type(/^Price/, '0.8');
        expect(box()).toBeChecked();
        await u.click(box()!);
        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(postedBody()).toEqual({
            itemId: 'item-2',
            quantity: 100,
            unitId: 'u-kg',
            unitCostAmount: 0.8,
        });
    });

    it('does not offer “Costs” to a farm without that module', async () => {
        // Break: the box is on by default, so every priced delivery of a free
        // farm would be refused with a module error.
        availableModules = ['INVENTORY'];
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        type(/^Price/, '0.8');
        expect(screen.queryByRole('checkbox', { name: /Costs/ })).toBeNull();
        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(postedBody()).not.toHaveProperty('recordPurchase');
    });

    it('keeps batch number, expiry and storage behind "More"', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        expect(screen.queryByLabelText('Batch number')).toBeNull();
        const more = screen.getByRole('button', { name: 'More' });
        expect(more).toHaveAttribute('aria-expanded', 'false');
        await u.click(more);
        expect(more).toHaveAttribute('aria-expanded', 'true');
        type('Batch number', 'BATCH-C');
        await pick(u, 'Storage location', 'Silo 2');
        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(postedBody()).toMatchObject({ lotCode: 'BATCH-C', locationId: 'bin-2' });
    });

    it('adds a new product in the same dialog, with the unit it is counted in', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await u.click(comboboxFor('Product'));
        await u.type(await screen.findByPlaceholderText('Search products…'), 'Diesel');
        await u.click(await screen.findByRole('option', { name: 'New product “Diesel”' }));

        expect(screen.getByLabelText(/^Name/)).toHaveValue('Diesel');
        type(/^Quantity/, '500');
        expect(save).toBeDisabled(); // neither a category nor a unit was guessed
        await pick(u, 'Category', 'Fuel');
        await pick(u, 'Unit', 'L');
        await waitFor(() => expect(save).not.toBeDisabled());
        await u.click(save);

        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
        expect(postedBody()).toEqual({
            newItem: { name: 'Diesel', category: 'FUEL', defaultUnitId: 'u-l' },
            quantity: 500,
            unitId: 'u-l',
        });
    });

    it('shows the products that look like the new name, and takes one instead', async () => {
        // Break: without it "Amonium nitrate" becomes a second product and the
        // stock of one fertiliser is split across two rows.
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await u.click(comboboxFor('Product'));
        await u.click(await screen.findByRole('option', { name: 'New product' }));
        type(/^Name/, 'amonium nitrat');
        await u.click(await screen.findByRole('button', { name: 'Ammonium nitrate' }));

        expect(screen.queryByLabelText(/^Name/)).toBeNull();
        type(/^Quantity/, '100');
        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(postedBody()).toMatchObject({ itemId: 'item-2', unitId: 'u-kg' });
        expect(postedBody()).not.toHaveProperty('newItem');
    });

    it('will not save a second product under a name the farm already has', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await u.click(comboboxFor('Product'));
        await u.click(await screen.findByRole('option', { name: 'New product' }));
        type(/^Name/, ' AMMONIUM  nitrate ');
        await pick(u, 'Category', 'Fertilizer');
        await pick(u, 'Unit', 'kg');
        type(/^Quantity/, '100');
        expect(screen.getByText('You already have this product. Choose it below.')).toBeInTheDocument();
        expect(save).toBeDisabled();
    });

    it('asks a plant-protection product for the two fields the diary prints', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await u.click(comboboxFor('Product'));
        await u.click(await screen.findByRole('option', { name: 'New product' }));
        type(/^Name/, 'Sample herbicide');
        expect(screen.queryByLabelText(/^PPP registration no/)).toBeNull();
        await pick(u, 'Category', 'Pesticide');
        await pick(u, 'Unit', 'L');
        type(/^Quantity/, '5');
        expect(save).toBeDisabled();
        type(/^PPP registration no/, 'PPP-7');
        type(/^Quarantine period/, '14');
        await waitFor(() => expect(save).not.toBeDisabled());
        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(postedBody().newItem).toEqual({
            name: 'Sample herbicide',
            category: 'PESTICIDE',
            defaultUnitId: 'u-l',
            pppRegistrationNo: 'PPP-7',
            quarantinePeriodDays: 14,
        });
    });

    it('starts on a new product for a farm that has none', async () => {
        // Break: the old dialog was disabled until a product existed, so the
        // first delivery needed a trip through another form.
        itemsData = [];
        const u = user();
        renderPage();
        await openDelivery(u);
        expect(screen.getByLabelText(/^Name/)).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Choose from the list' })).toBeNull();
    });

    const sentKey = (i: number) => apiPost.mock.calls[i][3].headers['Idempotency-Key'];
    // What `apiPost` throws when the answer never came: English, and status 0.
    const timedOut = () =>
        new ApiClientError('The server is taking too long to respond.', API_TIMEOUT_CODE, 0);

    it('keeps the form and the same key when the save fails', async () => {
        // Break: a fresh key on the second press records the delivery twice when
        // only the ANSWER of the first one was lost.
        apiPost.mockRejectedValueOnce(timedOut());
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        await u.click(save);
        await screen.findByRole('alert');
        expect(screen.getByLabelText(/^Quantity/)).toHaveValue('100');

        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
        expect(sentKey(1)).toBe(sentKey(0));
    });

    it.each([
        [
            'offline',
            new ApiClientError('You are offline. Your data is saved locally.', API_OFFLINE_CODE, 0),
            'No connection. Press “Save delivery” again. It will not be recorded twice.',
        ],
        [
            'no answer in time',
            timedOut(),
            'No answer from the server. Press “Save delivery” again. It will not be recorded twice.',
        ],
        [
            'a gateway error',
            new ApiClientError('Request failed with status 502', 'UNKNOWN', 502),
            'No answer from the server. Press “Save delivery” again. It will not be recorded twice.',
        ],
        [
            'a refusal without a code',
            new ApiClientError('Request failed with status 400', 'UNKNOWN', 400),
            'The delivery was not saved. Try again.',
        ],
        [
            'a refusal the server has words for',
            new ApiClientError('Няма такъв продукт.', 'PRODUCT_NOT_FOUND', 404),
            'Няма такъв продукт.',
        ],
    ])('says what happened in the reader\'s language: %s', async (_, failure, sentence) => {
        // Break: the api client's own sentences are English, and two of them
        // promise things about the data that are not true of this form.
        apiPost.mockRejectedValueOnce(failure);
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        await u.click(save);
        expect((await screen.findByRole('alert')).textContent).toBe(sentence);
    });

    it.each([
        ['has products', [ROUNDUP, NITRATE]],
        ['had none', []],
    ])('sends the same new product again after a lost answer — a farm that %s', async (_, before) => {
        // Break: the product list is re-read (a glance at another window is
        // enough) and now holds the product the lost answer was about. The form
        // then said "you already have it, choose it below", which is another
        // body, another key and a second delivery.
        itemsData = before;
        apiPost.mockRejectedValueOnce(timedOut());
        const u = user();
        const { rerender } = renderPage();
        const save = await openDelivery(u);
        if (before.length > 0) {
            await u.click(comboboxFor('Product'));
            await u.click(await screen.findByRole('option', { name: 'New product' }));
        }
        type(/^Name/, 'Diesel');
        await pick(u, 'Category', 'Fuel');
        await pick(u, 'Unit', 'L');
        type(/^Quantity/, '500');
        await u.click(save);
        await screen.findByRole('alert');

        itemsData = [
            ...before,
            {
                id: 'item-9',
                name: 'Diesel',
                category: 'FUEL',
                defaultUnit: { id: 'u-l', key: 'l', symbol: 'L', measure: 'VOLUME' },
            },
        ];
        rerender(pageElement());

        expect(screen.getByLabelText(/^Name/)).toHaveValue('Diesel');
        expect(screen.queryByText('You already have this product. Choose it below.')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Diesel' })).toBeNull();
        expect(save).not.toBeDisabled();
        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
        expect(apiPost.mock.calls[1][1]).toEqual(apiPost.mock.calls[0][1]);
        expect(sentKey(1)).toBe(sentKey(0));
    });

    it('does not turn a half-filled new product into the list when another one appears', async () => {
        itemsData = [];
        const u = user();
        const { rerender } = renderPage();
        await openDelivery(u);
        type(/^Name/, 'Diesel');
        itemsData = [NITRATE];
        rerender(pageElement());
        expect(screen.getByLabelText(/^Name/)).toHaveValue('Diesel');
    });

    it('keeps the key of a delivery that got no answer, whatever is changed in the form', async () => {
        // Break: a corrected quantity after a lost answer got a key of its own,
        // and both quantities were in stock. With one key the server either
        // records the corrected one or says that the first is already in.
        apiPost
            .mockRejectedValueOnce(timedOut())
            .mockRejectedValueOnce(
                new ApiClientError('Ключът е използван.', 'IDEMPOTENCY_KEY_REUSED', 409),
            );
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        await u.click(save);
        await screen.findByRole('alert');
        // The lists show whether it is there after all.
        expect(mutateLots).toHaveBeenCalled();
        expect(mutateItems).toHaveBeenCalled();

        type(/^Quantity/, '120');
        await u.click(save);
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(2));
        expect(sentKey(1)).toBe(sentKey(0));
        await waitFor(() =>
            expect(screen.getByRole('alert')).toHaveTextContent(
                'This delivery is already recorded, as you first sent it. Close the form and check it in the list.',
            ),
        );

        // Told so, the person opens a new form: that is a new delivery.
        await u.click(screen.getByRole('button', { name: 'Cancel' }));
        const saveAgain = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '120');
        await u.click(saveAgain);
        await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(3));
        expect(sentKey(2)).not.toBe(sentKey(0));
    });

    it('the same delivery typed again in a new form keeps the key of the lost answer', async () => {
        apiPost.mockRejectedValueOnce(timedOut());
        const u = user();
        renderPage();
        for (let i = 0; i < 2; i++) {
            const save = await openDelivery(u);
            await pick(u, 'Product', 'Ammonium nitrate');
            type(/^Quantity/, '100');
            await u.click(save);
            await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(i + 1));
            if (i === 0) {
                await screen.findByRole('alert');
                await u.click(screen.getByRole('button', { name: 'Cancel' }));
            }
        }
        expect(sentKey(1)).toBe(sentKey(0));
    });

    it('has a name for every control, with everything open', async () => {
        const u = user();
        renderPage();
        await openDelivery(u);
        await u.click(comboboxFor('Product'));
        await u.click(await screen.findByRole('option', { name: 'New product' }));
        type(/^Name/, 'amonium nitrat');
        await pick(u, 'Category', 'Pesticide');
        type(/^Price/, '0.8');
        await u.click(screen.getByRole('button', { name: 'More' }));
        const results = await axe(screen.getByRole('dialog'));
        expect(results.violations.map((v) => `${v.id}: ${v.nodes[0]?.html}`)).toEqual([]);
    });

    it('opens empty the second time', async () => {
        const u = user();
        renderPage();
        const save = await openDelivery(u);
        await pick(u, 'Product', 'Ammonium nitrate');
        type(/^Quantity/, '100');
        await u.click(save);
        await screen.findByTestId('delivery-saved');
        await waitFor(() =>
            expect(screen.queryByRole('button', { name: 'Save delivery' })).toBeNull(),
        );
        await openDelivery(u);
        expect(screen.getByLabelText(/^Quantity/)).toHaveValue('');
        // The last delivery's sentence is not about this one.
        expect(screen.queryByTestId('delivery-saved')).toBeNull();
    });
});

// ─── Price of a lot ──────────────────────────────────────────────────

describe('InventoryClient — the price of a lot', () => {
    const priceField = () => screen.getByLabelText('Price per L (€)');

    it('adds a price to a lot that has none', async () => {
        lotDetailData = { ...LOT_DETAIL, unitCostAmount: null };
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        expect(priceField()).toHaveValue('');
        const add = screen.getByRole('button', { name: 'Add price' });
        expect(add).toBeDisabled();
        type('Price per L (€)', '12,5');
        await u.click(add);
        await waitFor(() => expect(apiPatch).toHaveBeenCalled());
        // Only the price: sending the location too would "move" the lot.
        expect(apiPatch.mock.calls[0]).toEqual([
            '/api/t/acme/inventory/lots/lot-a',
            { unitCostAmount: 12.5 },
        ]);
        expect(mutateLot).toHaveBeenCalled();
        expect(mutateLots).toHaveBeenCalled();
    });

    it('corrects one, and an emptied field means "no price", not zero', async () => {
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        expect(priceField()).toHaveValue('12.5');
        const save = screen.getByRole('button', { name: 'Save price' });
        expect(save).toBeDisabled(); // unchanged
        type('Price per L (€)', 'abc');
        expect(save).toBeDisabled();
        type('Price per L (€)', '');
        await u.click(save);
        await waitFor(() => expect(apiPatch).toHaveBeenCalled());
        expect(apiPatch.mock.calls[0][1]).toEqual({ unitCostAmount: null });
    });

    it.each([
        [new ApiClientError('You are offline.', API_OFFLINE_CODE, 0), 'No connection. Try again.'],
        [new ApiClientError('Request timed out.', API_TIMEOUT_CODE, 0), 'No answer from the server. Try again.'],
        [new ApiClientError('Request failed with status 400', 'UNKNOWN', 400), 'The price was not saved. Try again.'],
        [new ApiClientError('Цената е твърде малка.', 'DELIVERY_COST_OUT_OF_RANGE', 400), 'Цената е твърде малка.'],
    ])('says why a price was not saved: %s', async (failure, sentence) => {
        apiPatch.mockRejectedValueOnce(failure);
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        type('Price per L (€)', '7');
        await u.click(screen.getByRole('button', { name: 'Save price' }));
        expect((await screen.findByRole('alert')).textContent).toBe(sentence);
    });

    it('names the supplier the delivery came from', async () => {
        lotDetailData = { ...LOT_DETAIL, supplier: 'Sample supplier' };
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        expect(screen.getByText('Supplier: Sample supplier')).toBeInTheDocument();
    });
});

// ─── Move lot ────────────────────────────────────────────────────────

describe('InventoryClient — moving a lot', () => {
    it('keeps Move disabled until a DIFFERENT bin is chosen', async () => {
        // Break: gating only on `moving` fires a PATCH that moves the lot to
        // where it already is — a no-op write in the operator's audit trail.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');

        // Untouched: `moveLocationId` is null, so the picker falls back to the
        // lot's own bin and there is nothing to commit.
        expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled();

        await pick(u, 'Storage location', 'Silo 2');
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Move' })).not.toBeDisabled(),
        );

        // Changing back to the lot's current bin makes it a no-op again.
        await pick(u, 'Storage location', 'Silo 1');
        await waitFor(() => expect(screen.getByRole('button', { name: 'Move' })).toBeDisabled());
    });

    it('PATCHes only the position and refreshes both reads', async () => {
        // Break: sending quantity here (or POSTing a movement) turns a shelf
        // move into ledger activity and corrupts on-hand.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        await pick(u, 'Storage location', 'Silo 2');
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Move' })).not.toBeDisabled(),
        );
        await u.click(screen.getByRole('button', { name: 'Move' }));

        await waitFor(() => expect(apiPatch).toHaveBeenCalled());
        expect(apiPatch.mock.calls[0]).toEqual([
            '/api/t/acme/inventory/lots/lot-a',
            { locationId: 'bin-2' },
        ]);
        expect(apiPost).not.toHaveBeenCalled();
        await waitFor(() => expect(mutateLot).toHaveBeenCalled());
        expect(mutateLots).toHaveBeenCalled();
    });

    it('surfaces a rejected move', async () => {
        const u = user();
        apiPatch.mockRejectedValueOnce(new Error('Silo 2 is full'));
        renderPage();
        await openLot(u, 'BATCH-A');
        await pick(u, 'Storage location', 'Silo 2');
        await u.click(screen.getByRole('button', { name: 'Move' }));

        expect(await screen.findByText('Silo 2 is full')).toBeInTheDocument();
    });
});

// ─── Movement form ───────────────────────────────────────────────────

describe('InventoryClient — stock movements', () => {
    const qtyBox = () => screen.getByPlaceholderText('0');

    it('receives against /receive with a bare quantity', async () => {
        // Break: sending `delta` (or hitting /adjust) on the receive tab
        // records the wrong movement type in the ledger.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        fireEvent.change(qtyBox(), { target: { value: '12' } });
        await u.click(screen.getByRole('button', { name: 'Post' }));

        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(apiPost.mock.calls[0]).toEqual([
            '/api/t/acme/inventory/lots/lot-a/receive',
            { quantity: 12 },
            undefined,
            // Repeated on a re-send, so the stock moves once.
            { headers: { 'Idempotency-Key': expect.any(String) } },
        ]);
        // The ledger is re-read after a movement, not left stale.
        await waitFor(() =>
            expect(apiGet).toHaveBeenCalledWith(
                '/api/t/acme/inventory/lots/lot-a/ledger?limit=50',
            ),
        );
    });

    it('refuses a non-positive receive', async () => {
        // Break: gating on `!mvQty` alone lets "-3" through as a RECEIPT,
        // which is a disguised adjustment with no reason recorded.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        fireEvent.change(qtyBox(), { target: { value: '-3' } });
        expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled();

        fireEvent.change(qtyBox(), { target: { value: '3' } });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Post' })).not.toBeDisabled(),
        );
    });

    it('adjusts against /adjust with a signed delta and a mandatory reason', async () => {
        // Break: dropping the reason requirement writes an unexplained
        // adjustment — the one movement type an auditor always asks about.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('radio', { name: 'Adjust' }));

        fireEvent.change(await screen.findByPlaceholderText('e.g. -2.5'), {
            target: { value: '-2.5' },
        });
        expect(screen.getByRole('button', { name: 'Post' })).toBeDisabled(); // no reason

        fireEvent.change(screen.getByPlaceholderText('e.g. stock count correction'), {
            target: { value: 'spillage' },
        });
        await waitFor(() =>
            expect(screen.getByRole('button', { name: 'Post' })).not.toBeDisabled(),
        );
        await u.click(screen.getByRole('button', { name: 'Post' }));

        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(apiPost.mock.calls[0]).toEqual([
            '/api/t/acme/inventory/lots/lot-a/adjust',
            { delta: -2.5, reason: 'spillage' },
            undefined,
            // Repeated on a re-send, so the stock moves once.
            { headers: { 'Idempotency-Key': expect.any(String) } },
        ]);
    });

    it('surfaces a rejected movement and keeps the modal open', async () => {
        const u = user();
        apiPost.mockRejectedValueOnce(new Error('Would take the lot negative'));
        renderPage();
        await openLot(u, 'BATCH-A');
        fireEvent.change(qtyBox(), { target: { value: '12' } });
        await u.click(screen.getByRole('button', { name: 'Post' }));

        expect(await screen.findByText('Would take the lot negative')).toBeInTheDocument();
        expect(document.getElementById('movement-form')).not.toBeNull();
    });
});

// ─── Withdrawing a harvest ───────────────────────────────────────────

describe('InventoryClient — withdrawing a harvest recorded by mistake', () => {
    const button = () => document.getElementById('lot-withdraw-harvest');

    it('is offered only for a lot a harvest made', async () => {
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        expect(button()).toBeNull();
    });

    it('needs a reason, posts it, and refreshes the lot', async () => {
        const u = user();
        lotDetailData = { ...LOT_DETAIL, isHarvest: true, withdrawnAt: null };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(button()!);
        const form = await waitFor(() => {
            const f = document.getElementById('withdraw-harvest-form');
            expect(f).not.toBeNull();
            return f!;
        });
        const confirm = within(form).getByRole('button', { name: 'Withdraw harvest' });
        expect(confirm).toBeDisabled();
        fireEvent.change(document.getElementById('withdraw-harvest-reason')!, { target: { value: 'wrong field' } });
        await waitFor(() => expect(confirm).not.toBeDisabled());
        await u.click(confirm);

        await waitFor(() => expect(apiPost).toHaveBeenCalled());
        expect(apiPost.mock.calls[0].slice(0, 2)).toEqual([
            '/api/t/acme/inventory/lots/lot-a/withdraw',
            { reason: 'wrong field' },
        ]);
        await waitFor(() => expect(mutateLot).toHaveBeenCalled());
        await waitFor(() => expect(document.getElementById('withdraw-harvest-form')).toBeNull());
    });

    it('keeps the dialog and the reason when the server refuses', async () => {
        const u = user();
        apiPost.mockRejectedValueOnce(new Error('No permission'));
        lotDetailData = { ...LOT_DETAIL, isHarvest: true, withdrawnAt: null };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(button()!);
        await waitFor(() => expect(document.getElementById('withdraw-harvest-reason')).not.toBeNull());
        const reason = document.getElementById('withdraw-harvest-reason') as HTMLInputElement;
        fireEvent.change(reason, { target: { value: 'wrong field' } });
        fireEvent.submit(document.getElementById('withdraw-harvest-form')!);
        expect(await screen.findByText('No permission')).toBeInTheDocument();
        expect(reason.value).toBe('wrong field');
    });

    it('a withdrawn lot says so, and takes no movement and no second withdrawal', async () => {
        lotDetailData = { ...LOT_DETAIL, isHarvest: true, withdrawnAt: '2026-08-05T00:00:00.000Z' };
        renderPage();
        await user().click(screen.getByText('BATCH-A'));
        await waitFor(() => expect(document.getElementById('lot-withdrawn-note')).not.toBeNull());
        expect(document.getElementById('lot-withdrawn-note')).toHaveTextContent('The lot takes no more movements.');
        expect(document.getElementById('movement-form')).toBeNull();
        expect(button()).toBeNull();
    });
});

// ─── Ledger rendering ────────────────────────────────────────────────

describe('InventoryClient — ledger', () => {
    const entry = (over: Any) => ({
        id: 'e1',
        type: 'RECEIPT',
        quantityDelta: 10,
        unitSymbol: 'L',
        occurredAt: '2027-01-05T00:00:00.000Z',
        reason: null,
        actor: null,
        ...over,
    });

    it('humanizes known movement types and falls back to the raw enum', async () => {
        // Break: a `t()` on a dynamic key throws for an enum member the
        // catalogue has not caught up with; the fallback keeps the row
        // readable instead of blanking the ledger.
        const u = user();
        apiGet.mockImplementation(async (url: string) => {
            if (url.includes('/ledger')) {
                return page([
                    entry({ id: 'e1', type: 'RECEIPT', quantityDelta: 10 }),
                    entry({ id: 'e2', type: 'SOMETHING_NEW', quantityDelta: -4 }),
                ]);
            }
            throw new Error(`unexpected GET ${url}`);
        });
        renderPage();
        await openLot(u, 'BATCH-A');

        expect(await screen.findByText('Receipt')).toBeInTheDocument();
        expect(screen.getByText('SOMETHING_NEW')).toBeInTheDocument();
    });

    it('signs the delta so an outflow can never read as an inflow', async () => {
        // Break: dropping the `> 0 ? '+' : ''` prefix renders "10 L" for both
        // a receipt and a consumption of 10.
        const u = user();
        apiGet.mockImplementation(async (url: string) => {
            if (url.includes('/ledger')) {
                return page([
                    entry({ id: 'e1', quantityDelta: 10 }),
                    entry({ id: 'e2', type: 'CONSUMPTION', quantityDelta: -4, reason: 'spray' }),
                ]);
            }
            throw new Error(`unexpected GET ${url}`);
        });
        renderPage();
        await openLot(u, 'BATCH-A');

        expect(await screen.findByText(/\+\s*10\s*L/)).toBeInTheDocument();
        expect(screen.getByText(/-\s*4\s*L/)).toBeInTheDocument();
        expect(screen.getByText('· spray')).toBeInTheDocument();
    });

    it('says the ledger is empty rather than rendering nothing', async () => {
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        expect(await screen.findByText('No movements yet.')).toBeInTheDocument();
    });

    it('falls back to an empty ledger when the read fails', async () => {
        // Break: an unhandled rejection here would leave the PREVIOUS lot's
        // ledger on screen under the new lot's header.
        const u = user();
        apiGet.mockImplementation(async (url: string) => {
            if (url.includes('/ledger')) throw new Error('offline');
            throw new Error(`unexpected GET ${url}`);
        });
        renderPage();
        await openLot(u, 'BATCH-A');
        expect(await screen.findByText('No movements yet.')).toBeInTheDocument();
    });
});

// ─── Traceability ────────────────────────────────────────────────────

describe('InventoryClient — lot genealogy', () => {
    const node = (over: Any) => ({
        id: 'n1',
        lotCode: 'BATCH-A',
        item: { id: 'item-1', name: 'Roundup', category: 'PESTICIDE' },
        unitSymbol: 'L',
        quantityOnHand: 40,
        fields: [],
        ...over,
    });

    it('does not fetch the genealogy until it is asked for', async () => {
        // Break: fetching eagerly costs a recall-graph walk on every lot the
        // operator merely glances at.
        const u = user();
        traceData = { root: node({}), ancestors: [], descendants: [] };
        renderPage();
        await openLot(u, 'BATCH-A');
        expect(screen.getByRole('button', { name: 'Show genealogy' })).toHaveAttribute(
            'aria-expanded',
            'false',
        );
        expect(screen.queryByText('Derived from')).toBeNull();
    });

    it('links the lot to its full trace page without fetching the trace', async () => {
        // Break: the read-only trace evidence page (A3) is reachable only by
        // typing its URL, so a recall is worked from the modal's summary.
        const u = user();
        renderPage();
        await openLot(u, 'BATCH-A');
        const link = screen.getByRole('link', { name: 'Open full trace' });
        expect(link).toHaveAttribute('href', '/t/acme/inventory/lots/lot-a/trace');
        expect(screen.getByRole('button', { name: 'Show genealogy' })).toHaveAttribute('aria-expanded', 'false');
    });

    it('renders the three groups with the parcels each lot touched', async () => {
        // Break: collapsing ancestors and descendants into one list destroys
        // the direction of a recall — upstream and downstream are not the
        // same question.
        const u = user();
        traceData = {
            root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
            ancestors: [
                node({
                    id: 'n-anc',
                    lotCode: 'SEED-1',
                    item: { id: 'i2', name: 'Wheat seed', category: 'SEED' },
                    fields: [{ id: 'f1', name: 'Нива 1' }],
                }),
            ],
            descendants: [node({ id: 'n-desc', lotCode: 'FLOUR-1' })],
        };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));

        expect(await screen.findByText('Derived from')).toBeInTheDocument();
        expect(screen.getByText('This lot')).toBeInTheDocument();
        expect(screen.getByText('Produced')).toBeInTheDocument();
        expect(screen.getByText('SEED-1')).toBeInTheDocument();
        expect(screen.getByText('FLOUR-1')).toBeInTheDocument();
        expect(screen.getByText('Seed')).toBeInTheDocument(); // humanized category
        expect(screen.getByText('Fields: Нива 1')).toBeInTheDocument();
        // Toggling back hides it again.
        await u.click(screen.getByRole('button', { name: 'Hide genealogy' }));
        expect(screen.queryByText('Derived from')).toBeNull();
    });

    it('says a lot has no genealogy rather than showing three empty groups', async () => {
        // Break: rendering the groups regardless implies a recall graph that
        // does not exist.
        const u = user();
        traceData = { root: node({}), ancestors: [], descendants: [] };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));

        expect(
            await screen.findByText('No genealogy recorded for this lot yet.'),
        ).toBeInTheDocument();
    });

    it('says which direction of a cut trace is incomplete, and why', async () => {
        // Break: a cut recall drawn like a whole one — the operator reads
        // "these are all the lots" when the walk stopped at a bound.
        const u = user();
        traceData = {
            root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
            ancestors: [node({ id: 'n-anc', lotCode: 'SEED-1' })],
            descendants: [node({ id: 'n-desc', lotCode: 'FLOUR-1' })],
            edges: [],
            unharvestedUses: [],
            earlyHarvests: [],
            documents: [],
            completeness: {
                upstream: { status: 'TRUNCATED', reasons: ['DEPTH'] },
                downstream: { status: 'COMPLETE', reasons: [] },
            },
        };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));

        const notes = await screen.findAllByRole('note');
        expect(notes).toHaveLength(1);
        expect(notes[0]).toHaveTextContent(
            'Incomplete — not every lot this one derives from was read. The chain is longer than the trace follows.',
        );
        expect(screen.queryByText(/not every lot produced from this one/)).toBeNull();
    });

    it('names WIDTH on the downstream note, and says unknown when the server sends no completeness', async () => {
        const u = user();
        traceData = {
            root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
            ancestors: [],
            descendants: [node({ id: 'n-desc', lotCode: 'FLOUR-1' })],
            edges: [],
            unharvestedUses: [],
            earlyHarvests: [],
            documents: [],
            completeness: {
                upstream: { status: 'COMPLETE', reasons: [] },
                downstream: { status: 'TRUNCATED', reasons: ['WIDTH'] },
            },
        };
        const { unmount } = renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
        expect(await screen.findByRole('note')).toHaveTextContent(
            'Incomplete — not every lot produced from this one was read. One step has more links than the trace reads.',
        );
        unmount();

        // An older server: no completeness field. Unknown, and SAID so: until
        // agr-A1-2b this window was silent, which reads as a whole trace.
        traceData = {
            root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
            ancestors: [node({ id: 'n-anc', lotCode: 'SEED-1' })],
            descendants: [],
        };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
        expect(await screen.findByText('SEED-1')).toBeInTheDocument();
        expect(screen.getAllByRole('note').map((n) => n.textContent)).toEqual([
            'Upstream: unknown — the server did not say whether every lot this one derives from was read.',
            'Downstream: unknown — the server did not say whether every lot produced from this one was read.',
            'Unknown: the server did not say whether a harvest in the lot was made inside a waiting period.',
            'Unknown: the server did not say whether stock was used on fields whose harvest is not listed here.',
            'Unknown: the server did not say whether documents are linked to the lots.',
        ]);
    });

    it('says unknown, not only that nothing is linked, for an empty genealogy from a silent server', async () => {
        const u = user();
        traceData = { root: node({ id: 'n-root', lotCode: 'BATCH-A' }), ancestors: [], descendants: [] };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
        expect(await screen.findAllByText(/: unknown — the server did not say/)).toHaveLength(2);
        expect(document.getElementById('lot-unharvested-unknown')).toHaveTextContent('Unknown: the server did not say');
    });

    it('tells stock used on an unharvested field and under a switched-off journal, five at most', async () => {
        const u = user();
        traceData = {
            root: node({
                id: 'n-root',
                lotCode: 'BATCH-A',
                fields: [{ id: 'f0', name: 'North block', usedWithoutJournalEntry: true }],
            }),
            ancestors: [],
            descendants: [],
            edges: [],
            completeness: {
                upstream: { status: 'COMPLETE', reasons: [] },
                downstream: { status: 'COMPLETE', reasons: [] },
            },
            unharvestedUses: Array.from({ length: 7 }, (_, i) => ({
                lotId: 'n-root',
                field: { id: `f${i}`, name: `Field ${i}` },
                lastUsedAt: '2026-04-10T09:00:00.000Z',
                harvestedSince: false,
            })),
        };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
        await screen.findByText(/BATCH-A was used on Field 0/);
        const uses = document.getElementById('lot-unharvested-uses');
        expect(uses).toHaveTextContent('No harvest from that field has gone into stock since.');
        expect(uses).toHaveTextContent('Not shown here: 2 more. Open the full trace to see them.');
        expect(uses).not.toHaveTextContent('Field 5');
        expect(document.getElementById('lot-used-without-journal')).toHaveTextContent('BATCH-A on North block');
    });

    it('says a harvest was cut at its source lots, and that the field list is short', async () => {
        const u = user();
        traceData = {
            root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
            ancestors: [node({ id: 'n-anc', lotCode: 'SEED-1', withdrawnAt: '2026-08-05T00:00:00.000Z' })],
            descendants: [],
            edges: [],
            completeness: {
                upstream: { status: 'TRUNCATED', reasons: ['DERIVATION'] },
                downstream: { status: 'COMPLETE', reasons: [] },
            },
            fieldsTruncated: true,
        };
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
        expect(await screen.findByText(/One harvest had more source lots than are recorded for it/)).toBeInTheDocument();
        expect(document.getElementById('trace-fields-cut')).toHaveTextContent('The list of fields is incomplete');
        // At 360 px the badge pushed the quantity out of the card. Nothing here
        // measures, so this holds that the code and its badges may wrap.
        expect(screen.getByText('Withdrawn').closest('.flex-wrap')).toHaveTextContent('SEED-1');
    });

    describe('witness path — how a lot got here', () => {
        afterEach(restoreViewport);

        // On a desktop the lot opens from its QR deep link: the row click is
        // the table's, and this suite is about the modal, not the table.
        async function openLotDesktop() {
            searchParams = new URLSearchParams('lotId=lot-a');
            renderPage();
            await waitFor(() => expect(document.getElementById('movement-form')).not.toBeNull());
        }

        // R (the traced harvest) ← H1 (a harvest recorded before the season
        // window, no marker) ← S1 (the seed it derived from), and R → BLEND
        // through a MERGE.
        const witnessTrace = () => ({
            root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
            ancestors: [
                node({
                    id: 'n-h1',
                    lotCode: 'HARV-OLD',
                    depth: 1,
                    witness: {
                        lotIds: ['n-root', 'n-h1'],
                        steps: [
                            { linkId: 'l1', type: 'DERIVATION', parentLotId: 'n-h1', childLotId: 'n-root', seasonBounded: true },
                        ],
                    },
                }),
                node({
                    id: 'n-s1',
                    lotCode: 'SEED-1',
                    depth: 2,
                    witness: {
                        lotIds: ['n-root', 'n-h1', 'n-s1'],
                        steps: [
                            { linkId: 'l1', type: 'DERIVATION', parentLotId: 'n-h1', childLotId: 'n-root', seasonBounded: true },
                            { linkId: 'l2', type: 'DERIVATION', parentLotId: 'n-s1', childLotId: 'n-h1', seasonBounded: false },
                        ],
                    },
                }),
            ],
            descendants: [
                node({
                    id: 'n-blend',
                    lotCode: 'BLEND-1',
                    depth: 1,
                    witness: {
                        lotIds: ['n-root', 'n-blend'],
                        steps: [
                            { linkId: 'l3', type: 'MERGE', parentLotId: 'n-root', childLotId: 'n-blend', seasonBounded: null },
                        ],
                    },
                }),
            ],
            edges: [],
            unharvestedUses: [],
            earlyHarvests: [],
            documents: [],
            completeness: {
                upstream: { status: 'COMPLETE', reasons: [] },
                downstream: { status: 'COMPLETE', reasons: [] },
            },
        });

        it('shows one ancestor\'s path lot by lot, and notes the harvest that is not season-bounded (desktop)', async () => {
            // Break: the reviewer sees SEED-1 listed as an ancestor with no way
            // to tell which harvest put it there — or that that harvest's
            // parents were never limited to its season.
            setViewport('desktop');
            const u = user();
            traceData = witnessTrace();
            await openLotDesktop();
            await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
            await screen.findByText('SEED-1');

            // Collapsed by default: no path, no season note.
            expect(screen.queryByRole('list', { name: 'Path from this lot to SEED-1' })).toBeNull();
            expect(screen.queryByRole('note')).toBeNull();

            const toggles = screen.getAllByRole('button', { name: 'How it got here' });
            // One per ancestor and descendant; the root has no path.
            expect(toggles).toHaveLength(3);
            await u.click(toggles[1]); // SEED-1, the second ancestor

            const path = await screen.findByRole('list', { name: 'Path from this lot to SEED-1' });
            const steps = within(path).getAllByRole('listitem');
            expect(steps.map((li) => li.textContent)).toEqual([
                'BATCH-A',
                '↑ DerivationHARV-OLD',
                '↑ DerivationSEED-1',
            ]);
            expect(screen.getByRole('note')).toHaveTextContent(
                "Harvest HARV-OLD: its source lots are not limited to its season, because it was recorded before that rule existed.",
            );
            expect(toggles[1]).toHaveAttribute('aria-expanded', 'true');

            await u.click(screen.getByRole('button', { name: 'Hide path' }));
            expect(screen.queryByRole('list', { name: 'Path from this lot to SEED-1' })).toBeNull();
        });

        it.each([
            ['NO_EARLIER_HARVEST', true, /no earlier harvest is recorded for its field/],
            ['OUTSIDE_SEASON', false, /no longer in the harvest’s season/],
        ])('says why a link is in doubt: %s', async (seasonState, seasonBounded, text) => {
            // Break: an unbounded harvest read as season-bounded, or every
            // doubt given the one reason that belongs to old records.
            const u = user();
            const data = witnessTrace();
            const steps = (data.ancestors[0] as unknown as { witness: { steps: Any[] } }).witness.steps;
            Object.assign(steps[0], { seasonState, seasonBounded });
            traceData = data;
            renderPage();
            await openLot(u, 'BATCH-A');
            await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
            await screen.findByText('SEED-1');
            await u.click(screen.getAllByRole('button', { name: 'How it got here' })[0]);
            expect((await screen.findByRole('note')).textContent).toMatch(text);
        });

        it('adds no season note to a season-bounded harvest or a blend (phone)', async () => {
            // Break: a note on every DERIVATION step — or on a MERGE, where no
            // season applies — would make the one that matters unreadable.
            setViewport('mobile');
            const u = user();
            traceData = witnessTrace();
            renderPage();
            await openLot(u, 'BATCH-A');
            await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
            await screen.findByText('SEED-1');
            const toggles = screen.getAllByRole('button', { name: 'How it got here' });

            await u.click(toggles[0]); // HARV-OLD — reached through a bounded step
            const path = await screen.findByRole('list', { name: 'Path from this lot to HARV-OLD' });
            expect(within(path).getAllByRole('listitem')).toHaveLength(2);
            await u.click(toggles[2]); // BLEND-1 — a MERGE
            const blend = await screen.findByRole('list', { name: 'Path from this lot to BLEND-1' });
            expect(within(blend).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
                'BATCH-A',
                '↓ BlendBLEND-1',
            ]);
            expect(screen.queryByRole('note')).toBeNull();
        });

        it('offers no path for an older server that sends no witness', async () => {
            setViewport('desktop');
            const u = user();
            traceData = {
                root: node({ id: 'n-root', lotCode: 'BATCH-A' }),
                ancestors: [node({ id: 'n-anc', lotCode: 'SEED-1' })],
                descendants: [],
            };
            await openLotDesktop();
            await u.click(screen.getByRole('button', { name: 'Show genealogy' }));
            await screen.findByText('SEED-1');
            expect(screen.queryByRole('button', { name: 'How it got here' })).toBeNull();
        });
    });

    it('shows a loading line while the genealogy is in flight', async () => {
        const u = user();
        traceData = undefined;
        traceLoading = true;
        renderPage();
        await openLot(u, 'BATCH-A');
        await u.click(screen.getByRole('button', { name: 'Show genealogy' }));

        expect(await screen.findByText('Loading genealogy…')).toBeInTheDocument();
    });
});

describe('InventoryClient — the count', () => {
    const NOT_COUNTED = {
        stockUseFrom: null,
        days: ['2026-05-04', '2026-05-05'],
        usedToday: false,
        products: [{ itemId: 'item-1', name: 'Roundup', unit: { id: 'u-l', symbol: 'L' }, onHand: 40, hasLots: true }],
    };
    beforeEach(() => {
        mutateCount.mockClear();
        stockCount = NOT_COUNTED;
        lotPage = page([LOT_A]);
        itemsData = [ROUNDUP];
    });

    it('is not on the page of somebody who may not count', () => {
        renderPage();
        expect(screen.queryByRole('button', { name: 'Stock count' })).toBeNull();
        expect(screen.queryByTestId('count-needed')).toBeNull();
    });

    it('says the diary does not deduct yet, and what the count did', async () => {
        const u = user();
        apiPost.mockResolvedValue({ stockUseFrom: '2026-05-04', products: [{ itemId: 'item-1' }], settledUses: 2 });
        renderPage(true);
        expect(screen.getByTestId('count-needed')).toBeInTheDocument();

        await u.click(screen.getByRole('button', { name: 'Stock count' }));
        fireEvent.change(screen.getByLabelText('Roundup (L)'), { target: { value: '38' } });
        await u.click(screen.getByRole('button', { name: 'Save count' }));

        await waitFor(() =>
            expect(apiPost).toHaveBeenCalledWith('/api/t/acme/inventory/count', {
                from: '2026-05-04',
                lines: [{ itemId: 'item-1', quantity: 38 }],
            }),
        );
        expect(await screen.findByTestId('count-saved')).toBeInTheDocument();
        await waitFor(() => expect(screen.queryByLabelText('Roundup (L)')).toBeNull());
        expect(mutateCount).toHaveBeenCalled();
        expect(mutateLots).toHaveBeenCalled();
    });

    it('stops asking once the farm has counted', () => {
        stockCount = { ...NOT_COUNTED, stockUseFrom: '2026-05-04' };
        renderPage(true);
        expect(screen.queryByTestId('count-needed')).toBeNull();
        expect(screen.getByText(/The diary deducts from stock from/)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Stock count' })).toBeInTheDocument();
    });
});
