/**
 * «Рента за година» (#3636; owner decisions 2026-12-21): one row per person
 * with their parcels, rent in EUR and kg side by side (never blended), the
 * kg said in EUR only at the farm's own price, what was paid and is due, a
 * note that payments are shared out per contract, and whatever could not be
 * counted. A reader sees the roll and no price field.
 *
 * Copy comes from the REAL `messages/en.json` via the project-wide next-intl
 * mock in `tests/rendered/setup.ts`. Synthetic names only.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { render, screen } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/rent/year',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme' }),
}));

jest.mock('@/lib/api-client', () => ({ apiPut: jest.fn() }));

const ROLL = {
    seasonYear: 2026,
    producePricePerTonneEur: 300,
    owners: [
        {
            ownerId: 'o1', fullName: 'Синт Иванов', deceased: false,
            lines: [{ leaseId: 'l1', cadastralId: '99871.1.1' }, { leaseId: 'l2', cadastralId: '99871.1.2' }],
            areaDca: 10, rentEur: 150, rentKg: 200, rentKgInEur: 60, paidEur: 30, paidKg: 0, dueEur: 120, dueKg: 200,
        },
        {
            ownerId: 'o2', fullName: 'Синт Георгиев', deceased: true,
            lines: [{ leaseId: 'l2', cadastralId: '99871.1.2' }],
            areaDca: 5, rentEur: 0, rentKg: 200, rentKgInEur: 60, paidEur: 0, paidKg: 0, dueEur: 0, dueKg: 200,
        },
    ],
    totals: { areaDca: 15, rentEur: 150, rentKg: 400, rentKgInEur: 120, paidEur: 30, paidKg: 0, dueEur: 120, dueKg: 400 },
    unresolved: [
        { reason: 'NO_AREA', leaseId: 'l1', lessorName: 'Синт ЕООД', cadastralId: '99871.1.3', ownerId: null, fullName: null },
        { reason: 'NO_HEIRS', leaseId: 'l2', lessorName: 'Синт Кооперация', cadastralId: '99871.1.2', ownerId: 'o2', fullName: 'Синт Георгиев' },
    ],
    options: { leases: [{ id: 'l1', lessorName: 'Синт ЕООД' }], localities: ['СИНТ-А'], landCategories: ['нива'] },
    truncated: false,
    leaseCap: 2000,
};

let served: unknown = ROLL;
const keys: string[] = [];
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        if (key) keys.push(key);
        return { data: served, isLoading: false, error: undefined, mutate: jest.fn() };
    },
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { setViewport, restoreViewport } from './viewport';
import { RentYearClient } from '@/app/t/[tenantSlug]/(app)/rent/year/RentYearClient';

const COPY = readCatalogue('en').ag.rentYear;

function mount(canWrite: boolean) {
    return render(<TooltipProvider delayDuration={0}><RentYearClient canWrite={canWrite} /></TooltipProvider>);
}

beforeEach(() => {
    served = ROLL;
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
        expect(table.textContent).toContain('150 EUR · 200 кг');
        // The kg at the farm's own price, and only that.
        expect(table.textContent).toContain(COPY.inEur.replace('{eur}', '60'));
        // A deceased owner with no heirs is marked.
        expect(table.textContent).toContain(COPY.deceased);
        // Control: a kg-only owner is not given a «0 EUR» half.
        const georgi = screen.getByText('Синт Георгиев').closest('tr')!;
        expect(georgi.textContent).toContain('200 кг');
        expect(georgi.textContent).not.toContain('EUR · 200 кг');
    });

    it('says payments are shared out per contract, and lists what could not be counted', () => {
        mount(true);
        expect(screen.getByText(COPY.paidNote)).toBeInTheDocument();
        const unresolved = document.getElementById('rent-year-unresolved')!;
        expect(unresolved.textContent).toContain(COPY.reasonArea.replace('{parcel}', '99871.1.3'));
        expect(unresolved.textContent).toContain(COPY.reasonHeirs.replace('{name}', 'Синт Георгиев'));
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
});
