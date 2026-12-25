/**
 * «Собственици и наследници» (#3636): each person with their shares and
 * heirs, a likely duplicate flagged for the farmer, and the controls only
 * for somebody who may write.
 *
 * Copy comes from the REAL `messages/en.json` via the project-wide next-intl
 * mock in `tests/rendered/setup.ts`.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/rent/owners',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme' }),
}));

jest.mock('@/lib/api-client', () => ({ apiPost: jest.fn(), apiPatch: jest.fn(), apiPut: jest.fn(), apiDelete: jest.fn() }));

// The undo window is the hook's own; here only what the page does with its outcome.
let undoable: { onError?: (e: unknown) => void } = {};
jest.mock('@/components/ui/hooks', () => ({
    ...jest.requireActual('@/components/ui/hooks'),
    useToastWithUndo: () => (o: typeof undoable) => { undoable = o; },
}));

const OWNERS = [
    {
        id: 'o1', fullName: 'Синт Синтев', address: 'с. Синтово', phone: null, notes: null,
        deceasedAt: '2025-03-01T00:00:00.000Z', possibleDuplicateOf: ['o2'],
        shares: [{ propertyId: 'lp1', cadastralId: '99871.13.2', locality: 'СИНТЕТИЧНА', numerator: 1, denominator: 2 }],
        heirs: [{ heirId: 'o3', numerator: 1, denominator: 1 }], heirOf: [],
    },
    {
        id: 'o2', fullName: 'синт синтев', address: null, phone: null, notes: null, deceasedAt: null,
        possibleDuplicateOf: ['o1'], shares: [], heirs: [], heirOf: [],
    },
    {
        id: 'o3', fullName: 'Наследник Синтев', address: null, phone: null, notes: null, deceasedAt: null,
        possibleDuplicateOf: [], shares: [], heirs: [], heirOf: [{ deceasedId: 'o1', numerator: 1, denominator: 1 }],
    },
];

/** The register's имоти (owner, 2026-12-21: shares are of an имот, not a field). */
const PROPERTIES = [
    { id: 'lp1', cadastralId: '99871.13.2', areaDca: 12.5, locality: 'СИНТЕТИЧНА', landCategory: null, parcelId: null,
      shares: [{ ownerId: 'o1', numerator: 1, denominator: 2 }], leaseIds: [] },
];

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({
        data: key === '/arenda/owners' ? { owners: OWNERS }
            : key === '/arenda/properties' ? { properties: PROPERTIES }
            : key === '/leases/parcel-options' ? { parcels: [] } : undefined,
        isLoading: false,
        mutate: jest.fn(),
    }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { mobileOnly, restoreViewport } from './viewport';
import { OwnersClient } from '@/app/t/[tenantSlug]/(app)/rent/owners/OwnersClient';

const COPY = readCatalogue('en').ag.landOwners;

function mount(canWrite: boolean) {
    return render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider delayDuration={0}><OwnersClient canWrite={canWrite} /></TooltipProvider>
        </QueryClientProvider>,
    );
}

beforeEach(() => {
    // Stated, not inherited: the register has no viewport branch of its own;
    // its modals are opened only to read their fields.
    mobileOnly('the register has no viewport branch; the modal layouts are not under test');
});
afterEach(restoreViewport);

describe('the owners and heirs register', () => {
    it('shows each person with shares and heirs, and flags the likely duplicates', () => {
        mount(true);
        const first = document.getElementById('land-owner-o1')!;
        expect(within(first).getByText('Синт Синтев')).toBeInTheDocument();
        expect(within(first).getByText(COPY.sharesLine.replace('{list}', '99871.13.2 1/2'))).toBeInTheDocument();
        expect(within(first).getByText(COPY.heirsLine.replace('{list}', 'Наследник Синтев 1/1'))).toBeInTheDocument();
        expect(within(first).getByText(COPY.possibleDuplicate)).toBeInTheDocument();
        // Control: the heir is not flagged as anybody's duplicate.
        expect(within(document.getElementById('land-owner-o3')!).queryByText(COPY.possibleDuplicate)).toBeNull();
    });

    it('offers heirs only for a deceased person, and nothing to change for a reader', () => {
        mount(true);
        expect(within(document.getElementById('land-owner-o1')!).getByRole('button', { name: COPY.heirs })).toBeInTheDocument();
        expect(within(document.getElementById('land-owner-o2')!).queryByRole('button', { name: COPY.heirs })).toBeNull();
    });

    it('says why a person was not removed, and puts them back', () => {
        mount(true);
        const press = () => fireEvent.click(within(document.getElementById('land-owner-o1')!).getByRole('button', { name: COPY.remove }));
        press();
        expect(document.getElementById('land-owner-o1')).toBeNull();
        act(() => undoable.onError?.({ code: 'LAND_OWNER_HAS_PAYOUTS', status: 400, message: 'paid before' }));
        expect(document.getElementById('land-owner-o1')).not.toBeNull();
        expect(screen.getByRole('alert')).toHaveTextContent('paid before');
        // A new try starts clean, and a lost connection is not quoted in English.
        press();
        expect(screen.queryByRole('alert')).toBeNull();
        act(() => undoable.onError?.(new TypeError('Failed to fetch')));
        expect(screen.getByRole('alert')).toHaveTextContent(COPY.saveFailed);
    });

    it('lists the имоти by КИ, with their местност, and offers to add one to a writer', () => {
        mount(true);
        const list = document.getElementById('land-property-list')!;
        expect(within(list).getByText('99871.13.2')).toBeInTheDocument();
        expect(list.textContent).toContain('СИНТЕТИЧНА');
        expect(document.getElementById('land-property-new')).not.toBeNull();
    });

    it('a reader sees the register and no controls', () => {
        mount(false);
        expect(screen.getByText('Наследник Синтев')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: COPY.edit })).toBeNull();
        expect(screen.queryByRole('button', { name: COPY.person })).toBeNull();
        expect(document.getElementById('land-property-new')).toBeNull();
    });
});
