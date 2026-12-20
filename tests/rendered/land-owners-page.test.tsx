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
import { render, screen, within } from '@testing-library/react';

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

const OWNERS = [
    {
        id: 'o1', fullName: 'Синт Синтев', address: 'с. Синтово', phone: null, notes: null,
        deceasedAt: '2025-03-01T00:00:00.000Z', possibleDuplicateOf: ['o2'],
        shares: [{ parcelId: 'p1', parcelName: 'SYNTH-1', numerator: 1, denominator: 2 }],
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

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({
        data: key === '/arenda/owners' ? { owners: OWNERS } : key === '/leases/parcel-options' ? { parcels: [] } : undefined,
        isLoading: false,
        mutate: jest.fn(),
    }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { mobileOnly, restoreViewport } from './viewport';
import { OwnersClient } from '@/app/t/[tenantSlug]/(app)/rent/owners/OwnersClient';

const COPY = readCatalogue('en').ag.landOwners;

function mount(canWrite: boolean) {
    return render(<TooltipProvider delayDuration={0}><OwnersClient canWrite={canWrite} /></TooltipProvider>);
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
        expect(within(first).getByText(COPY.sharesLine.replace('{list}', 'SYNTH-1 1/2'))).toBeInTheDocument();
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

    it('a reader sees the register and no controls', () => {
        mount(false);
        expect(screen.getByText('Наследник Синтев')).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: COPY.edit })).toBeNull();
        expect(screen.queryByRole('button', { name: COPY.person })).toBeNull();
    });
});
