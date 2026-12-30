/**
 * Rendered — RentClient (lease register) behaviour lock.
 *
 *   1. the create modal opens from the header action;
 *   2. the row status badge is driven by the shared lease-expiry clock
 *      (expiring within the window → "d left"; past end → "Expired");
 *   3. saving a lease revalidates the rent-roll KPI card's SWR key (not just
 *      the /leases key) — the fix for the stale-card / first-lease-vanish bug.
 */
import * as React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { WARN_DAYS } from '@/lib/agro/lease-expiry';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/rent',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
let mockCanExport = true;
let mockArt70 = false;
afterEach(() => { mockCanExport = true; mockArt70 = false; });
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    // RentRollCard's PDF link is wrapped in <UpgradeGate>, which reads the plan.
    useTenantContext: () => ({ plan: 'ENTERPRISE' }),
    // Whose role may export decides whether the downloads are offered.
    usePermissions: () => ({ reports: { export: mockCanExport } }),
}));

const apiPatch = jest.fn(async (..._a: unknown[]) => ({}));
const apiPost = jest.fn(async (..._a: unknown[]) => ({}));
const apiDelete = jest.fn(async (..._a: unknown[]) => ({}));
jest.mock('@/lib/api-client', () => ({
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiPatch: (...a: unknown[]) => apiPatch(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
    apiPut: jest.fn(async () => ({})),
    ApiClientError: class extends Error {},
}));

// Per-key SWR mock: distinct mutate spies for /leases vs /reports/rent-roll so
// we can assert the CARD key is revalidated on save.
const leasesMutate = jest.fn(async () => undefined);
const rentRollMutate = jest.fn(async () => undefined);
const registerMutate = jest.fn(async () => undefined);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let leasesData: any = { leases: [] };
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let rentRollData: any = { totalLeasedDca: 0, totals: [], activeLeaseCount: 0, lessorCount: 0, seasonYear: 2026, truncated: false, leaseCap: 2000, byLessor: [], expiringSoon: [] };
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string) => {
        if (key.startsWith('/leases/parcel-options')) {
            return { data: { parcels: [] }, isLoading: false, mutate: jest.fn() };
        }
        if (key.startsWith('/reports/rent-roll')) {
            return { data: rentRollData, isLoading: false, mutate: rentRollMutate };
        }
        if (key.startsWith('/leases')) {
            return { data: leasesData, isLoading: false, mutate: leasesMutate };
        }
        if (key.startsWith('/arenda/')) {
            return { data: { properties: [] }, isLoading: false, mutate: registerMutate };
        }
        return { data: undefined, isLoading: false, mutate: jest.fn() };
    },
}));

import { RentClient } from '@/app/t/[tenantSlug]/(app)/rent/RentClient';

const YMD = (offsetDays: number) => {
    const d = new Date(Date.now() + offsetDays * 86_400_000);
    return d.toISOString().slice(0, 10);
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lease(over: Record<string, any> = {}) {
    return {
        id: 'l1', parcelId: 'p1', lessorName: 'Иван Петров', lessorEik: null,
        kind: 'ARENDA', rentAmount: 60, rentUnit: 'лв/дка',
        startDate: YMD(-10), endDate: YMD(WARN_DAYS - 5), documentRef: null, notes: null,
        parcel: { id: 'p1', name: 'Нива 1', location: { id: 'loc-1', name: 'Стопанство 1' } },
        ...over,
    };
}

function renderClient() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
        <QueryClientProvider client={client}>
            <TooltipProvider>
                <main><RentClient tenantSlug="acme" permissions={{ canWrite: true }} art70={mockArt70} /></main>
            </TooltipProvider>
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    jest.clearAllMocks();
    leasesData = { leases: [] };
    rentRollData = { totalLeasedDca: 0, totals: [], activeLeaseCount: 0, lessorCount: 0, seasonYear: 2026, truncated: false, leaseCap: 2000, byLessor: [], expiringSoon: [] };
});

it('opens the create modal from the header action', async () => {
    renderClient();
    // Two "Lease" triggers (header button + Fab); the header one is first.
    fireEvent.click(screen.getAllByRole('button', { name: 'Lease' })[0]);
    // "New lease" renders twice (modal title + header) — assert the form id.
    await waitFor(() => expect(document.getElementById('lease-form')).not.toBeNull());
    expect(screen.getAllByText('New lease').length).toBeGreaterThan(0);
});

it('offers the registration data only to who may export (#4110)', () => {
    renderClient();
    expect(document.getElementById('rent-registration-link')).toHaveAttribute('href', '/api/t/acme/arenda/registration/pdf');
    mockCanExport = false;
    renderClient();
    expect(document.querySelectorAll('#rent-registration-link')).toHaveLength(1);
    mockCanExport = true;
});

it('drives the row status badge from the shared lease-expiry clock', async () => {
    leasesData = {
        leases: [
            lease({ id: 'l1', lessorName: 'Иван Петров', endDate: YMD(WARN_DAYS - 5) }), // within window → "d left"
            lease({ id: 'l2', lessorName: 'Петър Иванов', endDate: YMD(-3) }),            // past end → Expired
        ],
    };
    renderClient();
    await waitFor(() => expect(screen.getByText('Иван Петров')).toBeInTheDocument());
    expect(screen.getByText(/d left/)).toBeInTheDocument();
    expect(screen.getByText('Expired')).toBeInTheDocument();
});

it('revalidates the rent-roll card key when a lease is saved', async () => {
    leasesData = { leases: [lease({ id: 'l1' })] };
    rentRollData = { totalLeasedDca: 60, totals: [{ unit: 'лв/дка', total: 3600, paid: 0, outstanding: 3600 }], activeLeaseCount: 1, lessorCount: 1, seasonYear: 2026, truncated: false, leaseCap: 2000, byLessor: [], expiringSoon: [] };
    renderClient();
    // Open the edit modal via the row, then submit.
    fireEvent.click(screen.getByText('Иван Петров'));
    await waitFor(() => expect(screen.getByText('Save')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    // Both keys revalidate — the card key is the regression this locks.
    await waitFor(() => expect(rentRollMutate).toHaveBeenCalled());
    expect(leasesMutate).toHaveBeenCalled();
});

it('sends the office mark and the entry number of a contract (#4096)', async () => {
    leasesData = { leases: [lease({ id: 'l1' })] };
    renderClient();
    fireEvent.click(screen.getByText('Иван Петров'));
    await waitFor(() => expect(screen.getByText('Save')).toBeInTheDocument());
    fireEvent.change(document.getElementById('lease-entry-number-input')!, { target: { value: ' 55, том 1 ' } });
    fireEvent.click(document.getElementById('lease-office-registered')!);
    apiPatch.mockClear();
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(apiPatch).toHaveBeenCalled());
    expect(apiPatch.mock.calls[0][1]).toMatchObject({ lessorName: 'Иван Петров', officeRegistered: true, entryNumber: '55, том 1', entryDate: null });
});

it('lists a payment in another unit apart from the money still due', async () => {
    const row = { lessorEik: null, leaseCount: 1, leasedDca: 60, rentTotal: 3000, rentUnit: 'EUR_PER_DCA', paid: 0, outstanding: 3000 };
    rentRollData = {
        totalLeasedDca: 120, totals: [{ unit: '€/дка', total: 6000, paid: 0, outstanding: 6000 }],
        activeLeaseCount: 1, lessorCount: 2, seasonYear: 2026, truncated: false, leaseCap: 2000,
        byLessor: [
            { ...row, lessorName: 'Синт ЕООД', paidOther: [{ unit: 'кг/дка', amount: 500 }] },
            { ...row, lessorName: 'Синт Друг', paidOther: [] },
        ],
        expiringSoon: [],
    };
    renderClient();
    await waitFor(() => expect(document.getElementById('rent-roll-paid-other')).not.toBeNull());
    const text = document.getElementById('rent-roll-paid-other')!.textContent ?? '';
    expect(text).toContain('Синт ЕООД: 500 kg');
    expect(text).not.toContain('Синт Друг');
});

it('reads the contracts again once one\'s parcels are saved: they decide where its rent is paid', async () => {
    leasesData = { leases: [lease({ id: 'l1' })] };
    renderClient();
    fireEvent.click(screen.getByRole('button', { name: 'Parcels on the contract' }));
    await waitFor(() => expect(document.getElementById('lease-parcels-form')).not.toBeNull());
    expect(leasesMutate).not.toHaveBeenCalled();
    fireEvent.submit(document.getElementById('lease-parcels-form')!);
    await waitFor(() => expect(leasesMutate).toHaveBeenCalled());
    expect(rentRollMutate).toHaveBeenCalled();
    // And the parcels themselves, so the form opened again starts from them.
    expect(registerMutate).toHaveBeenCalled();
});

it.each([[true, 2], [false, 0]])('offers the rent-roll files only to a role that may export (%s)', (mayExport, links) => {
    mockCanExport = mayExport;
    // The card offers its files only once there is a contract to list.
    rentRollData = { totalLeasedDca: 60, totals: [{ unit: 'лв/дка', total: 3600, paid: 0, outstanding: 3600 }], activeLeaseCount: 1, lessorCount: 1, seasonYear: 2026, truncated: false, leaseCap: 2000, byLessor: [], expiringSoon: [] };
    renderClient();
    const files = Array.from(document.querySelectorAll('a')).filter((a) => a.href.includes('/reports/rent-roll'));
    expect(files).toHaveLength(links);
});

it('links «Заявление по чл. 70» only when the server says it is on', () => {
    renderClient();
    expect(document.getElementById('rent-art70-link')).toBeNull();
    // Control: its neighbour is there either way.
    expect(document.getElementById('rent-year-link')).not.toBeNull();
    mockArt70 = true;
    renderClient();
    expect(document.getElementById('rent-art70-link')).toHaveAttribute('href', '/t/acme/rent/art70');
});

it('says in the row and in the form that аренда is for at least five farming years (#4110)', async () => {
    const year = new Date().getUTCFullYear();
    leasesData = { leases: [lease({ startDate: `${year}-10-01`, endDate: `${year + 2}-09-30` })] };
    renderClient();
    expect(await screen.findByText('Under 5 farming years')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Иван Петров'));
    await waitFor(() => expect(document.getElementById('lease-law-notes')).not.toBeNull());
    const notes = () => document.getElementById('lease-law-notes')!.textContent;
    expect(notes()).toMatch(/shorter than five farming years.*property register/);
    // Typing the entry number answers the second; saving was never blocked.
    fireEvent.change(document.getElementById('lease-entry-number-input')!, { target: { value: '55' } });
    expect(notes()).not.toContain('property register');
    expect(screen.getByText('Save').closest('button')).toBeEnabled();
});
