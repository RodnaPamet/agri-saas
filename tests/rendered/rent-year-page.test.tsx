/**
 * «Рента за година» (#3636; owner decisions 2026-12-21): one row per person
 * with their parcels, rent in EUR and kg side by side (never blended), the
 * kg said in EUR only at the farm's own price, what was paid and is due, a
 * note on how payments are counted, and whatever could not be counted. A row
 * opens the person's payouts and the form that records one. A reader sees the
 * roll and the payouts, and no price field or form.
 *
 * Copy comes from the REAL `messages/en.json` via the project-wide next-intl
 * mock in `tests/rendered/setup.ts`. Synthetic names only.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/rent/year',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

let mockCanExport = true;
afterEach(() => { mockCanExport = true; });
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme' }),
    // Whose role may export decides whether the downloads are offered.
    usePermissions: () => ({ reports: { export: mockCanExport } }),
}));

const mockPost = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiPut: jest.fn(),
    apiDelete: jest.fn(),
    apiPost: (...a: unknown[]) => mockPost(...a),
}));

// The undo window is the hook's own; here only what the page does with its outcome.
let undoable: { action?: () => unknown; undoAction?: () => void; onCommit?: () => void; onError?: (error: unknown) => void } = {};
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => (o: typeof undoable) => { undoable = o; },
}));

const YEAR = new Date().getFullYear();
const ROLL = {
    seasonYear: YEAR,
    producePricePerTonneEur: 300,
    owners: [
        {
            ownerId: 'o1', fullName: 'Синт Иванов', deceased: false,
            lines: [
                { leaseId: 'l1', cadastralId: '99871.1.1', numerator: 1, denominator: 2, areaDca: 5, unit: '€/дка', rent: 150 },
                { leaseId: 'l2', cadastralId: '99871.1.2', numerator: 1, denominator: 4, areaDca: 5, unit: 'кг/дка', rent: 200 },
            ],
            areaDca: 10, rentEur: 150, rentKg: 200, rentKgInEur: 60, paidEur: 30, paidKg: 0, dueEur: 120, dueKg: 200, paidToDeceased: [],
        },
        {
            ownerId: 'o2', fullName: 'Синт Георгиев', deceased: true,
            lines: [{ leaseId: 'l2', cadastralId: '99871.1.2', numerator: 1, denominator: 4, areaDca: 5, unit: 'кг/дка', rent: 200 }],
            areaDca: 5, rentEur: 0, rentKg: 200, rentKgInEur: 60, paidEur: 0, paidKg: 0, dueEur: 0, dueKg: 200, paidToDeceased: [],
        },
    ],
    totals: { areaDca: 15, rentEur: 150, rentKg: 400, rentKgInEur: 120, paidEur: 30, paidKg: 0, dueEur: 120, dueKg: 400 },
    unresolved: [
        { reason: 'NO_AREA', leaseId: 'l1', lessorName: 'Синт ЕООД', cadastralId: '99871.1.3', ownerId: null, fullName: null, paidEur: null, paidKg: null },
        { reason: 'NO_HEIRS', leaseId: 'l2', lessorName: 'Синт Кооперация', cadastralId: '99871.1.2', ownerId: 'o2', fullName: 'Синт Георгиев', paidEur: null, paidKg: null },
        { reason: 'PAYMENT_NOT_SHARED', leaseId: 'l1', lessorName: 'Синт ЕООД', cadastralId: null, ownerId: null, fullName: null, paidEur: null, paidKg: null, amount: 700, unit: 'кг/дка' },
    ],
    options: { leases: [{ id: 'l1', lessorName: 'Синт ЕООД' }], localities: ['СИНТ-А'], landCategories: ['нива'] },
    truncated: false,
    leaseCap: 2000,
};

const PAYOUTS = [{
    id: 'pay1', number: 7, amountEur: 20, amountKg: 0, convertedKg: 100, convertedEur: 30, method: 'BANK',
    paidAt: '2026-10-01T00:00:00.000Z', receivedBy: 'Синт Пълномощник', note: null,
}];

let served: unknown = ROLL;
/** Keys that failed: a first read has no data, a later one keeps the previous answer. */
let failing: Record<string, { data?: unknown }> = {};
/** Keys still loading, answered from another key's data as `keepPreviousData` does. */
let pending: Record<string, unknown> = {};
let payouts: unknown[] = [];
const keys: string[] = [];
const mockMutate = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        if (key) keys.push(key);
        if (key && key in failing) return { data: failing[key].data, isLoading: false, error: new Error('down'), mutate: mockMutate };
        if (key && key in pending) return { data: pending[key], isLoading: true, error: undefined, mutate: mockMutate };
        const data = key?.startsWith('/arenda/rent/payouts') ? { payouts } : served;
        return { data, isLoading: false, error: undefined, mutate: mockMutate };
    },
}));

import { API_TIMEOUT_CODE, ApiClientError } from '@/lib/api-client';
import { TooltipProvider } from '@/components/ui/tooltip';
import { hasUnsavedChanges } from '@/lib/unsaved/registry';
import { setViewport, restoreViewport } from './viewport';
import { RentYearClient } from '@/app/t/[tenantSlug]/(app)/rent/year/RentYearClient';

const COPY = readCatalogue('en').ag.rentYear;

function mount(canWrite: boolean) {
    return render(<TooltipProvider delayDuration={0}><RentYearClient canWrite={canWrite} /></TooltipProvider>);
}

beforeEach(() => {
    served = ROLL;
    failing = {};
    pending = {};
    payouts = [];
    mockPost.mockReset().mockResolvedValue({});
    mockMutate.mockClear();
    keys.length = 0;
    // The table's own rows are what is asserted.
    setViewport('desktop');
});
afterEach(restoreViewport);

describe('«Рента за година»', () => {
    it('asks for this year\'s roll', () => {
        mount(true);
        expect(keys).toContain(`/arenda/rent?year=${new Date().getFullYear()}`);
    });

    it('shows each person with their parcels, rent in EUR and kg side by side, and what is due', () => {
        mount(true);
        const table = screen.getByTestId('rent-year-table');
        expect(table.textContent).toContain('Синт Иванов');
        expect(table.textContent).toContain('99871.1.1, 99871.1.2');
        expect(table.textContent).toContain('150 EUR · 200 kg');
        // The kg at the farm's own price, and only that.
        expect(table.textContent).toContain(COPY.inEur.replace('{eur}', '60'));
        // A deceased owner with no heirs is marked.
        expect(table.textContent).toContain(COPY.deceased);
        // Control: a kg-only owner is not given a «0 EUR» half.
        const georgi = screen.getByText('Синт Георгиев').closest('tr')!;
        expect(georgi.textContent).toContain('200 kg');
        expect(georgi.textContent).not.toContain('EUR · 200 kg');
    });

    it('says how payments are counted, and lists what could not be counted', () => {
        mount(true);
        expect(screen.getByText(COPY.paidNote)).not.toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: 'Explanation' }));
        expect(screen.getByText(COPY.paidNote)).toBeVisible();
        const unresolved = document.getElementById('rent-year-unresolved')!;
        expect(unresolved.textContent).toContain(COPY.reasonArea.replace('{parcel}', '99871.1.3'));
        expect(unresolved.textContent).toContain(COPY.reasonHeirs.replace('{name}', 'Синт Георгиев'));
        expect(unresolved.textContent).toContain(
            COPY.paymentNotShared.replace('{lessor}', 'Синт ЕООД').replace('{amount}', '700 kg'),
        );
    });

    it('offers the price only to a writer', () => {
        mount(true);
        expect(document.getElementById('rent-year-price')).not.toBeNull();
        restoreViewport();
        setViewport('desktop');
        document.body.innerHTML = '';
        mount(false);
        expect(document.getElementById('rent-year-price')).toBeNull();
        // The reader still sees the price that was typed.
        expect(document.body.textContent).toContain(COPY.price);
    });

    it('says plainly when there is nothing to count', () => {
        served = { ...ROLL, owners: [], unresolved: [], totals: { ...ROLL.totals, rentEur: 0, rentKg: 0 } };
        mount(true);
        expect(screen.getByText(COPY.emptyTitle)).toBeInTheDocument();
        expect(document.getElementById('rent-year-unresolved')).toBeNull();
    });

    it('names what a contract already paid for a part of a parcel nobody is entered for', () => {
        served = { ...ROLL, unresolved: [
            { reason: 'SHARES_INCOMPLETE', leaseId: 'l1', lessorName: 'Синт ЕООД', cadastralId: '99871.1.1', ownerId: null, fullName: null, paidEur: 75, paidKg: null },
        ] };
        mount(true);
        const text = document.getElementById('rent-year-unresolved')!.textContent;
        expect(text).toContain(COPY.sharesIncomplete.replace('{parcel}', '99871.1.1'));
        expect(text).toContain(COPY.sharesIncompletePaid.replace('{paid}', '75 EUR'));
    });

    const pick = (id: string, option: string) => {
        fireEvent.click(document.getElementById(id)!);
        fireEvent.click(screen.getByRole('option', { name: option }));
    };

    it('drops the other filters with the year they were offered for', () => {
        mount(true);
        pick('rent-year-locality', 'СИНТ-А');
        expect(keys.at(-1)).toContain('locality=');
        pick('rent-year-year', String(YEAR - 1));
        expect(keys.at(-1)).toBe(`/arenda/rent?year=${YEAR - 1}`);
    });

    it('never shows one year\'s figures under another, nor its price to overwrite', () => {
        pending = { [`/arenda/rent?year=${YEAR - 1}`]: ROLL };
        failing = { [`/arenda/rent?year=${YEAR - 2}`]: { data: ROLL } };
        mount(true);
        pick('rent-year-year', String(YEAR - 1));
        expect(screen.queryByText('Синт Иванов')).toBeNull();
        expect(document.getElementById('rent-year-price')).toBeNull();
        pick('rent-year-year', String(YEAR - 2));
        expect(screen.queryByText('Синт Иванов')).toBeNull();
        expect(document.getElementById('rent-year-price')).toBeNull();
        expect(screen.getByText(COPY.loadFailed)).toBeInTheDocument();
    });

    it('says when the figures shown could not be read again', () => {
        failing = { [`/arenda/rent?year=${YEAR}`]: { data: ROLL } };
        mount(true);
        expect(screen.getByText('Синт Иванов')).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent(COPY.loadFailed);
    });

    it('keeps the statement and the CSV in the ⋯ menu', () => {
        mount(false);
        expect(screen.queryByText(COPY.statement)).toBeNull();
        fireEvent.click(screen.getByTestId('action-cluster-more'));
        expect(screen.getByText(COPY.statement)).toBeInTheDocument();
    });
});

describe('a person\'s payouts', () => {
    const field = (id: string) => document.getElementById(id) as HTMLInputElement;
    const openRow = (name = 'Синт Иванов') => fireEvent.click(screen.getByText(name));

    it('opens from the row, over the whole season, with what each parcel earns', () => {
        mount(true);
        openRow();
        expect(keys).toContain(`/arenda/rent/payouts?year=${new Date().getFullYear()}&ownerId=o1`);
        expect(document.getElementById('rent-payout-figures')!.textContent).toContain('120 EUR · 200 kg');
        const lines = document.getElementById('rent-payout-lines')!.textContent;
        expect(lines).toContain(COPY.lineShare.replace('{share}', '1/2').replace('{area}', '5'));
        expect(lines).toContain('150 EUR');
        expect(lines).toContain('200 kg');
        expect(screen.getByText(COPY.noPayouts)).toBeInTheDocument();
    });

    it('a parcel that earns no produce reads 0 kg, not 0 EUR', () => {
        const [first, second] = ROLL.owners;
        served = { ...ROLL, owners: [first, { ...second, lines: [{ ...second.lines[0], rent: 0 }] }] };
        mount(true);
        openRow('Синт Георгиев');
        const lines = document.getElementById('rent-payout-lines')!.textContent;
        expect(lines).toContain('0 kg');
        expect(lines).not.toContain('EUR');
    });

    it('lists a payout with its number, who took it and its receipt', () => {
        payouts = PAYOUTS;
        mount(true);
        openRow();
        const list = document.getElementById('rent-payout-list')!;
        // 20 EUR of rent in money and 30 EUR in place of 100 кг, handed over together.
        expect(list.textContent).toContain('50 EUR');
        expect(list.textContent).toContain('№ 7');
        expect(list.textContent).toContain(COPY.methodBank);
        expect(list.textContent).toContain('Синт Пълномощник');
        expect(list.querySelector('a')!.getAttribute('href')).toBe('/api/t/acme/arenda/rent/payouts/pay1/receipt');
        expect(list.querySelector('button')).not.toBeNull();
    });

    it('offers what is due, previews produce paid in money, and sends kilograms for the server to price', async () => {
        mount(true);
        openRow();
        expect(field('rent-payout-eur').value).toBe('120');
        fireEvent.change(field('rent-payout-eur'), { target: { value: '100,50' } });
        fireEvent.change(field('rent-payout-converted'), { target: { value: '100' } });
        // 0,1 т at 300 EUR/т.
        expect(document.getElementById('rent-payout-summary')!.textContent).toContain('130.5 EUR');
        fireEvent.click(document.getElementById('rent-payout-save')!);
        await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
        const [url, body] = mockPost.mock.calls[0];
        expect(url).toBe('/api/t/acme/arenda/rent/payouts');
        expect(body).toMatchObject({ ownerId: 'o1', amountEur: 100.5, amountKg: 0, convertedKg: 100, method: 'CASH', receivedBy: null, note: null });
        expect(body.paidAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(body).not.toHaveProperty('convertedEur');
        // What the payer was shown, for the server to refuse another.
        expect(body.pricePerTonneEur).toBe(300);
        // Not offered again: the season still on screen holds the sum as due.
        await waitFor(() => expect(field('rent-payout-eur').value).toBe(''));
        expect(document.getElementById('rent-payout-save')).toBeDisabled();
    });

    it('knows a payout that is typed and not recorded (#3903)', async () => {
        mount(true);
        openRow();
        // The 120 EUR offered is what is due, not something typed.
        expect(field('rent-payout-eur').value).toBe('120');
        expect(hasUnsavedChanges()).toBe(false);
        for (const id of ['rent-payout-kg', 'rent-payout-converted', 'rent-payout-received-by', 'rent-payout-note']) {
            fireEvent.change(field(id), { target: { value: '5' } });
            expect([id, hasUnsavedChanges()]).toEqual([id, true]);
            fireEvent.change(field(id), { target: { value: '' } });
            expect([id, hasUnsavedChanges()]).toEqual([id, false]);
        }
        fireEvent.change(field('rent-payout-eur'), { target: { value: '50' } });
        expect(hasUnsavedChanges()).toBe(true);
        fireEvent.click(document.getElementById('rent-payout-save')!);
        await waitFor(() => expect(hasUnsavedChanges()).toBe(false));
    });

    it('waits for the whole season instead of counting from the filtered row', () => {
        const season = `/arenda/rent?year=${YEAR}`;
        mount(true);
        fireEvent.click(document.getElementById('rent-year-lease')!);
        fireEvent.click(screen.getByRole('option', { name: 'Синт ЕООД' }));
        pending = { [season]: undefined };
        openRow();
        expect(screen.getByText(COPY.figuresLoading)).toBeInTheDocument();
        expect(document.getElementById('rent-payout-figures')).toBeNull();
        expect(document.getElementById('rent-payout-form')).toBeNull();
    });

    it('says so when the whole season cannot be read', () => {
        mount(true);
        fireEvent.click(document.getElementById('rent-year-lease')!);
        fireEvent.click(screen.getByRole('option', { name: 'Синт ЕООД' }));
        failing = { [`/arenda/rent?year=${YEAR}`]: {} };
        openRow();
        expect(screen.getByRole('alert')).toHaveTextContent(COPY.loadFailed);
        expect(document.getElementById('rent-payout-form')).toBeNull();
    });

    it('leads from an heir to what the person they inherit from was paid', () => {
        served = { ...ROLL, owners: [
            { ...ROLL.owners[0], paidToDeceased: [{ ownerId: 'gone', fullName: 'Синт Покоен', eur: 30, kg: 0 }] },
        ] };
        payouts = PAYOUTS;
        mount(true);
        openRow();
        expect(screen.getByText(COPY.paidToDeceased.replace('{paid}', '30 EUR').replace('{name}', 'Синт Покоен'), { exact: false })).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: COPY.seePayouts }));
        expect(keys).toContain(`/arenda/rent/payouts?year=${YEAR}&ownerId=gone`);
        // Their rent has passed on: their payouts and receipts are all there is.
        expect(document.getElementById('rent-payout-list')!.textContent).toContain('№ 7');
        expect(document.getElementById('rent-payout-figures')).toBeNull();
        expect(document.getElementById('rent-payout-form')).toBeNull();
    });

    it('keeps a removed payout out of sight when the person is opened again, until it is undone', () => {
        payouts = PAYOUTS;
        mount(true);
        openRow();
        fireEvent.click(document.querySelector('#rent-payout-list button')!);
        expect(document.getElementById('rent-payout-list')).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(document.getElementById('rent-payout-form')).toBeNull();
        openRow();
        expect(document.getElementById('rent-payout-form')).not.toBeNull();
        expect(document.getElementById('rent-payout-list')).toBeNull();
        act(() => undoable.undoAction?.());
        expect(document.getElementById('rent-payout-list')!.textContent).toContain('№ 7');
    });

    it('sends no method when only produce was handed over', async () => {
        mount(true);
        openRow('Синт Георгиев');
        // Rent in kind only: there is no money field to fill in.
        expect(field('rent-payout-eur')).toBeNull();
        fireEvent.change(field('rent-payout-kg'), { target: { value: '50,5' } });
        fireEvent.click(document.getElementById('rent-payout-save')!);
        await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
        expect(mockPost.mock.calls[0][1]).toMatchObject({ amountEur: 0, amountKg: 50.5, method: null, pricePerTonneEur: null });
    });

    it('will not save what is not an amount', () => {
        mount(true);
        openRow();
        fireEvent.change(field('rent-payout-eur'), { target: { value: '1,234' } });
        expect(screen.getByText(COPY.amountEurInvalid)).toBeInTheDocument();
        expect(document.getElementById('rent-payout-save')).toBeDisabled();
    });

    it('asks for the price before produce is paid in money', () => {
        served = { ...ROLL, producePricePerTonneEur: null };
        mount(true);
        openRow();
        expect(field('rent-payout-converted')).toBeDisabled();
        expect(screen.getByText(COPY.convertedNoPrice)).toBeInTheDocument();
    });

    it('says why a payout was refused and keeps what was typed', async () => {
        mockPost.mockRejectedValue(new ApiClientError('refused', 'RENT_PRICE_CHANGED', 400));
        mount(true);
        openRow();
        fireEvent.change(field('rent-payout-note'), { target: { value: 'бел' } });
        fireEvent.click(document.getElementById('rent-payout-save')!);
        expect(await screen.findByText('refused')).toBeInTheDocument();
        expect(field('rent-payout-note').value).toBe('бел');
    });

    it.each([
        // The browser says the same of a request that never left and of one
        // whose answer was lost.
        ['a dropped connection', new TypeError('Failed to fetch'), 'payoutUncertain'],
        ['an answer cut short', new SyntaxError('Unexpected end of JSON input'), 'payoutUncertain'],
        ['refused without a reason', new ApiClientError('Request failed', 'UNKNOWN', 403), 'payoutFailed'],
        ['no answer in time', new ApiClientError('The server took too long to respond.', API_TIMEOUT_CODE, 0), 'payoutUncertain'],
        ['an error page', new ApiClientError('Request failed', 'UNKNOWN', 502), 'payoutUncertain'],
    ] as const)('does not quote the browser, nor claim to know: %s', async (_case, err, copy) => {
        mockPost.mockRejectedValue(err);
        mount(true);
        openRow();
        fireEvent.click(document.getElementById('rent-payout-save')!);
        expect(await screen.findByText(COPY[copy])).toBeInTheDocument();
        // It may be on record: the list is read again.
        expect(mockMutate).toHaveBeenCalled();
    });

    it('says it was not recorded when there was no network to send it over', async () => {
        const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        mockPost.mockRejectedValue(new TypeError('Failed to fetch'));
        mount(true);
        openRow();
        fireEvent.click(document.getElementById('rent-payout-save')!);
        expect(await screen.findByText(COPY.payoutFailed)).toBeInTheDocument();
        online.mockRestore();
    });

    it('sends the same payment again under the same key, and another under its own', async () => {
        const save = async (times: number) => {
            fireEvent.click(document.getElementById('rent-payout-save')!);
            await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(times));
            await waitFor(() => expect(document.getElementById('rent-payout-form')!.querySelector('[aria-busy="true"]')).toBeNull());
        };
        const key = (call: number) => mockPost.mock.calls[call][3].headers['Idempotency-Key'];
        mockPost.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        mount(true);
        openRow();
        fireEvent.change(field('rent-payout-eur'), { target: { value: '50' } });
        await save(1);
        expect(await screen.findByText(COPY.payoutUncertain)).toBeInTheDocument();
        await save(2);
        expect(key(0)).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
        expect(key(1)).toBe(key(0));
        // Recorded: the same sum typed again is a second payment.
        await waitFor(() => expect(field('rent-payout-eur').value).toBe(''));
        mockPost.mockRejectedValueOnce(new TypeError('Failed to fetch'));
        fireEvent.change(field('rent-payout-eur'), { target: { value: '50' } });
        await save(3);
        expect(key(2)).not.toBe(key(0));
        expect(await screen.findByText(COPY.payoutUncertain)).toBeInTheDocument();
        fireEvent.change(field('rent-payout-eur'), { target: { value: '60' } });
        await save(4);
        expect(key(3)).not.toBe(key(2));
    });

    it('sends an unconfirmed payment again as it was, although it is no longer due, and does not call it unrecorded offline', async () => {
        const save = async (times: number) => {
            await act(async () => { fireEvent.click(document.getElementById('rent-payout-save')!); });
            expect(mockPost).toHaveBeenCalledTimes(times);
        };
        mockPost.mockRejectedValue(new TypeError('Failed to fetch'));
        mount(true);
        openRow();
        // The money is left as offered.
        fireEvent.change(field('rent-payout-kg'), { target: { value: '50' } });
        // It was recorded: read again, the season has the money paid.
        served = { ...ROLL, owners: [{ ...ROLL.owners[0], paidEur: 150, dueEur: 0, paidKg: 50, dueKg: 150 }] };
        await save(1);
        expect(field('rent-payout-eur').value).toBe('120');
        const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        await save(2);
        online.mockRestore();
        expect(screen.getByText(COPY.payoutUncertain)).toBeInTheDocument();
        expect(screen.queryByText(COPY.payoutFailed)).toBeNull();
        const [first, again] = mockPost.mock.calls;
        expect(again[1]).toEqual(first[1]);
        expect(again[3]).toEqual(first[3]);
    });

    it('stays open while a payout is being saved, so a refusal is seen', async () => {
        let refuse: (e: unknown) => void = () => {};
        mockPost.mockReturnValue(new Promise((_, reject) => { refuse = reject; }));
        mount(true);
        openRow();
        fireEvent.click(document.getElementById('rent-payout-save')!);
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        await act(async () => refuse(new ApiClientError('refused', 'RENT_PRICE_CHANGED', 400)));
        expect(screen.getByText('refused')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        expect(document.getElementById('rent-payout-form')).toBeNull();
    });

    it('says when the payouts on screen could not be read again', () => {
        failing = { [`/arenda/rent/payouts?year=${YEAR}&ownerId=o1`]: { data: { payouts: PAYOUTS } } };
        mount(true);
        openRow();
        expect(document.getElementById('rent-payout-list')!.textContent).toContain('№ 7');
        expect(screen.getByText(COPY.figuresStale)).toBeInTheDocument();
    });

    it('says a removal did not go through, on the person or on the page once closed', () => {
        const failed = COPY.payoutRemoveFailed.replace('{number}', '7').replace('{name}', 'Синт Иванов');
        payouts = PAYOUTS;
        mount(true);
        openRow();
        fireEvent.click(document.querySelector('#rent-payout-list button')!);
        fireEvent.click(screen.getByRole('button', { name: 'Close' }));
        act(() => undoable.onError?.(new TypeError('Failed to fetch')));
        expect(screen.getByRole('alert')).toHaveTextContent(failed);
        expect(mockMutate).toHaveBeenCalled();
        openRow();
        // Once, and beside the payout that is back on the list.
        expect(screen.getAllByText(failed)).toHaveLength(1);
        expect(document.getElementById('rent-payout-list')!.textContent).toContain('№ 7');
        fireEvent.click(document.querySelector('#rent-payout-list button')!);
        expect(screen.queryByText(failed)).toBeNull();
        act(() => undoable.onError?.(new ApiClientError('refused', 'RENT_PAYOUT_NOT_FOUND', 404)));
        expect(screen.getByText('refused')).toBeInTheDocument();
    });

    it('shows a reader the payouts and no way to change them', () => {
        payouts = PAYOUTS;
        mount(false);
        openRow();
        const list = document.getElementById('rent-payout-list')!;
        expect(list.querySelector('a')).not.toBeNull();
        expect(list.querySelector('button')).toBeNull();
        expect(document.getElementById('rent-payout-form')).toBeNull();
    });
});

describe('a role that may not export', () => {
    it('is offered neither the statement, the CSV nor a receipt', () => {
        mockCanExport = false;
        payouts = PAYOUTS;
        mount(true);
        expect(screen.queryByTestId('action-cluster-more')).toBeNull();
        fireEvent.click(screen.getByText('Синт Иванов'));
        const list = document.getElementById('rent-payout-list')!;
        // The payout itself is still there to read.
        expect(list.textContent).toContain('№ 7');
        expect(list.querySelector('a')).toBeNull();
    });
});
