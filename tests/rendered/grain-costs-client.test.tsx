import type { TriggerUndoToastInput } from '@/components/ui/hooks/use-toast-with-undo';
/**
 * `/grain/costs` — the cost-ENTRY register, executed.
 *
 * The page's structural contract lives in `tests/unit/costs-page-contract`
 * and `tests/unit/costs-list-shell-adoption`; both read source TEXT and
 * contribute no runtime coverage. This file renders the thing.
 *
 * ── Which viewport, and why it matters here ─────────────────────────
 *
 * `tests/rendered/setup.ts` answers `matches: false` to every media
 * query, so the jsdom default is a PHONE — and this page passes
 * `mobileFallback: 'card'`, which means `MobileCardList` renders and
 * DROPS every column without `meta.mobileCard`. The table assertions
 * therefore pin `setViewport('desktop')` explicitly; the phone block
 * pins `mobile` rather than inheriting it, so a future change to the
 * global stub cannot silently move which branch these tests exercise.
 */

/**
 * PARTIAL module doubles, both spread from the real thing (#481).
 *
 * `@/lib/api-client` is spread because the tests below drive the list through a
 * stubbed `global.fetch` and the REAL client — replacing the module wholesale
 * would leave `apiGet` undefined and break every one of them. The repo's
 * partial-barrel-mock trap, used deliberately here rather than tripped over.
 *
 * `@/components/ui/hooks` is spread for the same reason — `CostsClient` also
 * uses `useDebounce` from it — and overridden so the undo toast's DEFERRED
 * commit can be driven by hand. The commit is what fires five seconds later,
 * so a test that cannot invoke it can assert the optimistic removal and
 * nothing about what the server was told.
 */
const apiDeleteMock = jest.fn();
jest.mock('@/lib/api-client', () => {
    const actual = jest.requireActual('@/lib/api-client');
    return { ...actual, apiDelete: (...a: unknown[]) => apiDeleteMock(...a) };
});

// The real exported config type, not `any`: the capture below is the whole
// point of the double, so its shape is worth the compiler checking. A
// type-only import is erased, so it does not disturb `jest.mock` hoisting.
let lastUndoToast: TriggerUndoToastInput | null = null;
jest.mock('@/components/ui/hooks', () => {
    const actual = jest.requireActual('@/components/ui/hooks');
    return {
        ...actual,
        useToastWithUndo: () => (cfg: TriggerUndoToastInput) => { lastUndoToast = cfg; },
        useToast: () => ({
            error: jest.fn(), success: jest.fn(), info: jest.fn(),
            warning: jest.fn(), dismiss: jest.fn(),
        }),
    };
});

import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';

import { restoreViewport, setViewport } from './viewport';

let mockSearch = new URLSearchParams();
jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(),
        replace: jest.fn(),
        back: jest.fn(),
        forward: jest.fn(),
        refresh: jest.fn(),
        prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/grain/costs',
    useSearchParams: () => mockSearch,
    useParams: () => ({ tenantSlug: 'acme' }),
}));

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantCurrencySymbol: () => '€',
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme', currencySymbol: '€' }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { CostsClient, type CostRow } from '@/app/t/[tenantSlug]/(app)/grain/costs/CostsClient';
import { CostEntryFormModal } from '@/app/t/[tenantSlug]/(app)/grain/costs/CostEntryFormModal';
const enMessages = readCatalogue('en');

const COPY = enMessages.grain.costs;
const CATS = enMessages.grainEnums.costCategory;

function costRow(over: Partial<CostRow> = {}): CostRow {
    return {
        id: 'ce-1',
        category: 'FUEL',
        amount: 340.5,
        currency: 'BGN',
        incurredOn: '2026-08-01T00:00:00.000Z',
        supplier: 'Petrol AD',
        invoiceFileId: null,
        plantingId: null,
        seasonId: null,
        locationId: null,
        parcelId: null,
        leaseId: null,
        itemId: null,
        planting: null,
        season: null,
        location: null,
        parcel: null,
        item: null,
        invoiceFile: null,
        ...over,
    };
}

function renderPage(rows: CostRow[] = [costRow()], canWrite = true, truncated = false) {
    const qc = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    return render(
        <NextIntlClientProvider locale="en" messages={enMessages}>
            <QueryClientProvider client={qc}>
                <TooltipProvider>
                <CostsClient
                    fetchedAt={1767225600000}
                    tenantSlug="acme"
                    initialRows={rows}
                    initialTotalCount={truncated ? 900 : rows.length}
                    initialTruncated={truncated}
                    permissions={{ canWrite }}
                />
                </TooltipProvider>
            </QueryClientProvider>
        </NextIntlClientProvider>,
    );
}

/**
 * The entry modal on its own.
 *
 * Rendered directly rather than opened through the register, because
 * every assertion below is about which CONTROLS exist for a given basis —
 * and routing that through a button click plus a Radix portal makes the
 * result depend on how fast the runner mounts, which is exactly how the
 * first version of these tests failed on CI and passed locally.
 */
function renderModal(record: CostRow | null = null) {
    return render(modal(record, true));
}

function modal(
    record: CostRow | null,
    open: boolean,
    qc = new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    }),
) {
    return (
        <NextIntlClientProvider locale="en" messages={enMessages}>
            <QueryClientProvider client={qc}>
                <TooltipProvider>
                    <CostEntryFormModal
                        open={open}
                        setOpen={() => {}}
                        tenantSlug="acme"
                        record={record}
                    />
                </TooltipProvider>
            </QueryClientProvider>
        </NextIntlClientProvider>
    );
}

beforeEach(() => {
    global.fetch = jest.fn(() =>
        Promise.resolve({ ok: true, json: async () => ({ rows: [], totalCount: 0, truncated: false }) }),
    ) as unknown as typeof fetch;
    apiDeleteMock.mockReset().mockResolvedValue(undefined);
    lastUndoToast = null;
});

afterEach(restoreViewport);

describe('grain costs — the register renders (DESKTOP)', () => {
    it('shows an entry with its category, supplier and RECORDED currency', () => {
        setViewport('desktop');
        renderPage();

        const table = screen.getByRole('table');
        expect(within(table).getByText(CATS.FUEL)).toBeVisible();
        expect(within(table).getByText('Petrol AD')).toBeVisible();
        // The recorded code, never a tenant symbol: entries in different
        // currencies share one list and there is no FX table in this repo,
        // so one symbol over all of them would be a claim the data cannot
        // support.
        expect(within(table).getByText('340.5 BGN')).toBeVisible();
        expect(within(table).queryByText(/€/)).not.toBeInTheDocument();
    });

    it('states the attribution, or an em-dash when there is none', () => {
        setViewport('desktop');
        renderPage([
            costRow({ id: 'a', seasonId: 's-1', season: { id: 's-1', name: '2026 Main' } }),
            costRow({ id: 'b' }),
        ]);

        const table = screen.getByRole('table');
        expect(within(table).getByText('2026 Main')).toBeVisible();
        expect(within(table).getAllByText('—').length).toBeGreaterThan(0);
    });

    it('marks which entries carry an invoice', () => {
        setViewport('desktop');
        renderPage([
            costRow({ id: 'a', invoiceFileId: 'f-1', invoiceFile: { id: 'f-1', originalName: 'inv.pdf' } }),
            costRow({ id: 'b' }),
        ]);

        expect(screen.getAllByLabelText(COPY.hasInvoice).length).toBe(1);
    });

    it('discloses a truncated page instead of presenting it as the total', () => {
        setViewport('desktop');
        renderPage([costRow()], true, true);
        // A capped page shown as a total is a wrong answer delivered
        // confidently — the notice is the difference.
        expect(screen.getByRole('status')).toHaveTextContent(/Showing 1 of 900/);
    });
});

describe('grain costs — the create affordance (PHONE)', () => {
    it('offers the create button to a writer, as a bare noun', () => {
        setViewport('mobile');
        renderPage();

        const btn = screen.getByRole('button', { name: COPY.addCost });
        expect(btn).toBeVisible();
        // Bare entity noun — the Plus glyph carries the verb.
        expect(btn).toHaveTextContent(/^Cost$/);
    });

    it('hides the create button from a reader', () => {
        setViewport('mobile');
        renderPage([costRow()], false);
        expect(screen.queryByRole('button', { name: COPY.addCost })).not.toBeInTheDocument();
    });

    /**
     * #2583 — a phone BROWSER could not delete an expense at all.
     *
     * `MobileCardList` omits every column with no `mobileCard` meta, and the
     * actions column had none, so edit and delete were desktop-only. The iOS
     * app has its own delete, which is why this went unnoticed: the gap only
     * shows on Android or in a phone browser, where the only remedy was "find
     * a desktop".
     *
     * Asserted in the PHONE branch deliberately — the desktop block above
     * passes with or without the fix, so a desktop assertion is a control that
     * cannot express this failure.
     *
     * The fetch stub has to SERVE the row here. `beforeEach` answers every
     * request with `rows: []`, and the card branch mounts on an effect, so any
     * `await` lets that empty refetch replace `initialRows` and the card list
     * renders its empty state — which is what the first version of this test
     * measured.
     */
    function serveOneRow() {
        global.fetch = jest.fn(() =>
            Promise.resolve({
                ok: true,
                json: async () => ({ rows: [costRow()], totalCount: 1, truncated: false }),
            }),
        ) as unknown as typeof fetch;
    }

    it('offers delete and edit on a phone, not only on a desktop', async () => {
        setViewport('mobile');
        serveOneRow();
        renderPage();

        // The card list, not the table — if this id is absent the assertions
        // below would be about the desktop branch and prove nothing.
        expect(await screen.findByTestId('cost-delete-ce-1')).toBeInTheDocument();
        expect(await screen.findByTestId('cost-edit-ce-1')).toBeInTheDocument();
        expect(document.getElementById('mobile-card-list')).not.toBeNull();
    });

    it('withholds both affordances from a reader on a phone', async () => {
        setViewport('mobile');
        serveOneRow();
        renderPage([costRow()], false);

        // The card must have RENDERED for this absence to mean anything — a
        // missing testid on an empty list is the vacuous pass the first version
        // of this test returned.
        await screen.findByText('Petrol AD');
        expect(document.getElementById('mobile-card-list')).not.toBeNull();
        expect(screen.queryByTestId('cost-delete-ce-1')).not.toBeInTheDocument();
        expect(screen.queryByTestId('cost-edit-ce-1')).not.toBeInTheDocument();
    });

    it('opens the create modal, and its confirm keeps the VERB', () => {
        setViewport('mobile');
        renderPage();

        const user = userEvent.setup();
        return user.click(screen.getByRole('button', { name: COPY.addCost })).then(async () => {
            // The header button is a bare noun; the modal's confirm is
            // verbed, because a confirmation surface has to declare the
            // action rather than name the subject.
            // The Modal renders its title in both the dialog label and
            // the visible header, so this is legitimately more than one node.
            expect((await screen.findAllByText(COPY.form.newTitle)).length).toBeGreaterThan(0);
            expect(
                screen.getByRole('button', { name: COPY.form.createCost }),
            ).toBeVisible();
        });
    });
});

describe('grain costs — the category facet (PHONE)', () => {
    it('offers every category, not only the ones already used', async () => {
        setViewport('mobile');
        // The list holds ONE fuel entry. A facet derived from loaded rows
        // would offer only FUEL — and the category someone opens the
        // filter to check is precisely the one nothing was filed under.
        renderPage([costRow({ category: 'FUEL' })]);

        const user = userEvent.setup();
        const filterBtn = screen
            .getAllByRole('button')
            .find((b) => /filter/i.test(b.textContent ?? ''));
        expect(filterBtn).toBeDefined();
        await user.click(filterBtn!);

        // Open the Category facet itself — the popover lists facets first.
        const facetEntry = await screen.findByText(enMessages.grainEnums.costCategoryFacet);
        await user.click(facetEntry);

        // Every category, including ones no row uses. Awaited individually
        // because the panel renders its options after the facet opens.
        // findAll: a chosen facet can echo its label in the active-filter
        // chip as well as the option list, which is not a defect.
        expect((await screen.findAllByText(CATS.PAYROLL)).length).toBeGreaterThan(0);
        expect((await screen.findAllByText(CATS.RENT)).length).toBeGreaterThan(0);
        expect((await screen.findAllByText(CATS.PESTICIDE)).length).toBeGreaterThan(0);
    });
});

describe('grain costs — the empty state', () => {
    it('invites a first entry rather than just reporting emptiness', () => {
        setViewport('mobile');
        renderPage([]);

        expect(screen.getByText(COPY.emptyTitle)).toBeVisible();
        expect(
            screen.getAllByRole('button', { name: COPY.addCost }).length,
        ).toBeGreaterThan(0);
    });
});

// ─────────────────────────────────────────────────────────────────────
// THE ALLOCATION BASIS — the farmer's choice of which land carries a
// cost. Its default is the whole promise of the feature: a form nobody
// touches must keep writing what it always wrote.
// ─────────────────────────────────────────────────────────────────────

describe('grain costs — the allocation basis (PHONE)', () => {
    it('offers the basis, defaulting to today\'s behaviour', async () => {
        setViewport('mobile');
        renderModal();

        expect(await screen.findByText(COPY.form.allocationBasisLabel)).toBeVisible();
        // TARGET, and it SAYS what TARGET means rather than leaving the
        // farmer to infer it from an option label. The sentence is a
        // `description` and not a `hint` precisely so it is on the surface
        // — FormField puts a hint behind an InfoTooltip, and on a phone
        // that is a tap nobody makes.
        expect(screen.getByText(COPY.form.allocationBasis.TARGET)).toBeVisible();
        expect(screen.getByText(COPY.form.allocationBasisHint.TARGET)).toBeVisible();
        // The parcel picker belongs to PARCEL_SUBSET alone.
        expect(screen.queryByText(COPY.form.allocationParcelsLabel)).not.toBeInTheDocument();
    });

    it('reads a saved subset back, picker and all', async () => {
        setViewport('mobile');
        // Rendered from a persisted row rather than driven through the
        // basis dropdown: this asserts the CONDITIONAL SURFACE (which
        // controls exist for which basis), and driving a Radix popover to
        // get there makes the assertion depend on how fast the CI runner
        // mounts a portal — which is how this test failed the first time.
        renderModal(
            costRow({
                category: 'PAYROLL',
                allocationBasis: 'PARCEL_SUBSET',
                allocationParcelIds: ['par-1', 'par-2'],
            }),
        );

        expect(await screen.findByText(COPY.form.allocationParcelsLabel)).toBeVisible();
        // The explanation follows the choice — each basis spends the money
        // differently, so one static sentence would be wrong for two of
        // the three.
        expect(screen.getByText(COPY.form.allocationBasisHint.PARCEL_SUBSET)).toBeVisible();
        expect(screen.getByText(COPY.form.allocationBasis.PARCEL_SUBSET)).toBeVisible();
    });

    it('drops the attribution kinds that name a PLACE once a basis chose the land', async () => {
        setViewport('mobile');
        renderModal(costRow({ allocationBasis: 'HOLDING' }));

        await screen.findByText(COPY.form.allocationBasisLabel);
        // The server refuses planting / field / parcel alongside a
        // non-TARGET basis, and an offer that ends in a 400 is worse than
        // no offer. The link control itself stays — a season is a time
        // scope, not a place.
        expect(screen.getByText(COPY.form.linkKindLabel)).toBeVisible();
        expect(screen.getByText(COPY.form.allocationBasisHint.HOLDING)).toBeVisible();
    });
});

/**
 * Opening a cost and saving it untouched must change nothing.
 *
 * The form fills itself with `reset()` in an effect, and three more effects
 * tidy it when the category, the link kind or the basis moves. On the first
 * pass those three still see the EMPTY form's values, so what they tidied away
 * was the entry just loaded: its planting, its lease, its crop. The case above
 * ("reads a saved subset back") only asks whether a picker is on the screen,
 * which it is, with nothing in it.
 *
 * What is asserted is the request, because that is what the server stores.
 */
describe('grain costs — an edit nobody touched sends the same cost back (PHONE)', () => {
    const LINKS = {
        plantingId: null, seasonId: null, locationId: null, parcelId: null, leaseId: null, itemId: null,
    };

    /** Opened the way the page opens it: mounted closed, then given the row. */
    async function saveAfter(
        record: CostRow,
        touch: (user: ReturnType<typeof userEvent.setup>) => Promise<void> = async () => {},
    ) {
        setViewport('mobile');
        const sent: Array<Record<string, unknown>> = [];
        global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
            if (init?.method === 'PATCH') {
                sent.push(JSON.parse(String(init.body)) as Record<string, unknown>);
                return { ok: true, json: async () => ({ id: record.id }) };
            }
            if (url.endsWith(`/grain/costs/${record.id}`)) {
                return { ok: true, json: async () => ({ description: 'Note' }) };
            }
            return { ok: true, json: async () => [] };
        }) as unknown as typeof fetch;

        const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const view = render(modal(null, false, qc));
        view.rerender(modal(record, true, qc));
        const user = userEvent.setup();
        // The stored note arrives from its own read; saving before it lands is
        // a different question.
        await screen.findByDisplayValue('Note');
        // The form moves the caret to the amount 60 ms after it opens. A picker
        // opened before that is closed by the move, and its option is clicked
        // on the way out: no hand is that quick, but this test is.
        await waitFor(() => expect(document.getElementById('cost-amount-input')).toHaveFocus());
        await touch(user);
        await user.click(screen.getByRole('button', { name: COPY.form.saveCost }));
        await waitFor(() => expect(sent).toHaveLength(1));
        return sent[0];
    }

    it.each([
        ['a planting', 'FUEL', { plantingId: 'pl-1' }],
        ['a season', 'FUEL', { seasonId: 'se-1' }],
        ['a field', 'FUEL', { locationId: 'lo-1' }],
        ['a parcel', 'FUEL', { parcelId: 'pa-1' }],
        ['a lease', 'RENT', { leaseId: 'le-1' }],
    ])('keeps the link to %s', async (_name, category, link) => {
        const body = await saveAfter(costRow({ category, ...link }));
        expect(body).toMatchObject({ ...LINKS, ...link, allocationBasis: 'TARGET' });
    });

    it('keeps the link to a product', async () => {
        expect(await saveAfter(costRow({ itemId: 'it-1' }))).toMatchObject({ ...LINKS, itemId: 'it-1' });
    });

    // Old payroll rows could name a planting AND a season. The server refuses
    // two links on every save, so leaving the links out of the request would
    // lock such a row for good; it goes back with the one the form shows.
    it('sends an old row that has two links back with one', async () => {
        const body = await saveAfter(costRow({ category: 'PAYROLL', plantingId: 'pl-1', seasonId: 'se-1' }));
        expect(body).toMatchObject({ ...LINKS, plantingId: 'pl-1' });
    });

    it('keeps the crop a cost was typed for', async () => {
        const body = await saveAfter(
            costRow({ category: 'PAYROLL', allocationBasis: 'CROP', commodityCanonical: 'wheat' }),
        );
        expect(body).toMatchObject({ allocationBasis: 'CROP', commodityCanonical: 'Wheat' });
    });

    it('keeps the chosen parcels', async () => {
        const body = await saveAfter(
            costRow({ category: 'PAYROLL', allocationBasis: 'PARCEL_SUBSET', allocationParcelIds: ['pa-1', 'pa-2'] }),
        );
        expect(body).toMatchObject({ allocationBasis: 'PARCEL_SUBSET', allocationParcelIds: ['pa-1', 'pa-2'] });
    });

    // The other direction: a choice the farmer DOES make still retires the
    // answer it contradicts. Without these, dropping the tidy-up altogether
    // would pass everything above and send the server a pair it refuses.
    const pick = (inputId: string, label: string) => async (user: ReturnType<typeof userEvent.setup>) => {
        await user.click(document.getElementById(inputId)!);
        await user.click(await screen.findByRole('option', { name: label }));
    };

    it('drops the planting when the cost is spread over the whole farm', async () => {
        const body = await saveAfter(
            costRow({ plantingId: 'pl-1' }),
            pick('cost-allocation-basis-input', COPY.form.allocationBasis.HOLDING),
        );
        expect(body).toMatchObject({ ...LINKS, allocationBasis: 'HOLDING' });
    });

    it('drops the lease when the cost stops being rent', async () => {
        const body = await saveAfter(
            costRow({ category: 'RENT', leaseId: 'le-1' }),
            pick('cost-category-input', CATS.FUEL),
        );
        expect(body).toMatchObject({ ...LINKS, category: 'FUEL' });
    });

    it('drops the crop when the basis moves away from it', async () => {
        const body = await saveAfter(
            costRow({ category: 'PAYROLL', allocationBasis: 'CROP', commodityCanonical: 'wheat' }),
            pick('cost-allocation-basis-input', COPY.form.allocationBasis.TARGET),
        );
        expect(body).toMatchObject({ allocationBasis: 'TARGET', commodityCanonical: null });
    });

    it('does not carry a planting id over to another kind of link', async () => {
        const body = await saveAfter(
            costRow({ plantingId: 'pl-1' }),
            pick('cost-link-kind-input', COPY.form.linkKind.season),
        );
        expect(body).toMatchObject(LINKS);
    });

    // A column left out of the request is one the server keeps. The product was
    // the one link this form never cleared: «none» brought it back on the next
    // open, and a planting picked instead was refused as a second link.
    it.each([['no link', 'none'], ['another kind of link', 'planting']] as const)(
        'drops the product when the farmer picks %s',
        async (_name, kind) => {
            const body = await saveAfter(
                costRow({ itemId: 'it-1' }),
                pick('cost-link-kind-input', COPY.form.linkKind[kind]),
            );
            expect(body).toMatchObject(LINKS);
        },
    );
});

/**
 * Deleting an expense — agrent-ios#481.
 *
 * The owner ruled "Ask, then 5 s «Отмени»", web too, and the flow already
 * existed. What it did NOT do was tell an already-deleted entry apart from a
 * failure: a raw `fetch` with `!res.ok` sent a 404 down the error path, and the
 * error path RESTORES the optimistic removal. So deleting something a second
 * time — or something another tab had removed — put the row back and left it
 * there until a refetch, which a farmer reads as the delete having failed.
 *
 * Both directions are asserted, and the second is what gives the first its
 * teeth: "a 404 is tolerated" is satisfied completely by a change that
 * swallows EVERY error, which would hide a real failure to delete a money
 * record.
 */
describe('deleting a cost entry (agrent-ios#481)', () => {
    /**
     * `setViewport('desktop')` is load-bearing, not hygiene.
     *
     * Rendered tests run as a PHONE by default, and the `actions` column
     * declares no `mobileCard` — so `MobileCardList` omits it and the delete
     * control does not exist in the card branch at all. A test without this
     * would fail looking for a button that is correctly absent, and one that
     * "fixed" it by relaxing the query would assert nothing.
     *
     * That absence is a real gap rather than a test artefact, filed separately:
     * the owner's ruling was "web too", and a farmer on a phone-sized BROWSER
     * has no way to delete an expense from this list.
     */
    function deleteFirstRow() {
        const trigger = screen.getByLabelText(COPY.deleteCost);
        trigger.click();
    }

    it('treats a 404 COST_ENTRY_NOT_FOUND as already gone, and does NOT restore the row', async () => {
        const { ApiClientError } = jest.requireActual('@/lib/api-client') as {
            ApiClientError: new (m: string, c: string, s: number) => Error;
        };
        apiDeleteMock.mockRejectedValue(
            new ApiClientError('That cost entry was not found.', 'COST_ENTRY_NOT_FOUND', 404),
        );

        setViewport('desktop');
        renderPage([costRow()]);
        deleteFirstRow();
        expect(lastUndoToast).not.toBeNull();

        // The deferred commit, driven by hand. `onError` is what would put the
        // row back, so the assertion is that the action RESOLVES.
        await expect(lastUndoToast!.action()).resolves.toBeUndefined();
    });

    it('still rethrows a REAL failure — the control that gives the above its teeth', async () => {
        const { ApiClientError } = jest.requireActual('@/lib/api-client') as {
            ApiClientError: new (m: string, c: string, s: number) => Error;
        };
        apiDeleteMock.mockRejectedValue(
            new ApiClientError('Server exploded.', 'INTERNAL', 500),
        );

        setViewport('desktop');
        renderPage([costRow()]);
        deleteFirstRow();
        expect(lastUndoToast).not.toBeNull();

        // Rejects, so `onError` runs and the snapshot is restored. Without this
        // test, tolerating the 404 and tolerating everything are the same pass.
        await expect(lastUndoToast!.action()).rejects.toThrow('Server exploded.');
    });
});

describe('one expense from its address (#3927)', () => {
    afterEach(() => {
        mockSearch = new URLSearchParams();
    });
    const answers = () => {
        const asked: string[] = [];
        global.fetch = jest.fn(async (url: string) => {
            asked.push(String(url));
            const one = String(url).endsWith('/grain/costs/ce-7');
            return {
                ok: true, status: 200, headers: new Headers(),
                json: async () => (one ? costRow({ id: 'ce-7', supplier: 'Synthetic Supplier' }) : { rows: [], totalCount: 0, truncated: false, items: [] }),
            } as Response;
        }) as unknown as typeof fetch;
        return asked;
    };

    it('opens its form filled', async () => {
        mockSearch = new URLSearchParams('costId=ce-7');
        const asked = answers();
        renderPage([]);
        expect(await screen.findByDisplayValue('Synthetic Supplier')).toBeInTheDocument();
        // Once by the page, and once by the form, which reads its own record.
        expect(asked.filter((url) => url.endsWith('/ce-7'))).toHaveLength(2);
    });

    it('opens nothing for somebody who may only look', async () => {
        mockSearch = new URLSearchParams('costId=ce-7');
        const asked = answers();
        renderPage([], false);
        await Promise.resolve();
        expect(asked.filter((url) => url.endsWith('/ce-7'))).toHaveLength(0);
    });
});
