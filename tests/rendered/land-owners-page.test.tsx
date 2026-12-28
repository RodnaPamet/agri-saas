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
import { cleanup, act, fireEvent, render, screen, within } from '@testing-library/react';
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

/** What the server says merging o2 into another entry would move, or why not. */
let mergePlan: { data?: unknown; error?: unknown; isValidating?: boolean } = {};
const swrOptions = jest.fn();
const reread = jest.fn(() => Promise.resolve());

jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null, options?: unknown) => key?.includes('/merge?') ? (swrOptions(key, options), {
        isLoading: false, isValidating: false, mutate: jest.fn(), ...mergePlan,
    }) : ({
        data: key === '/arenda/owners' ? { owners: OWNERS }
            : key === '/arenda/properties' ? { properties: PROPERTIES }
            : key === '/leases/parcel-options' ? { parcels: [] } : undefined,
        isLoading: false,
        mutate: reread,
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

describe('merging a person entered twice (#3765)', () => {
    const api = jest.requireMock('@/lib/api-client') as { apiPost: jest.Mock };
    const PLAN = {
        shares: [{
            propertyId: 'lp1', cadastralId: '99871.13.2', moving: { numerator: 1, denominator: 4 },
            existing: { numerator: 1, denominator: 2 }, total: { numerator: 3, denominator: 4 },
        }],
        heirs: 0,
        inherits: [{
            deceasedId: 'o9', fullName: 'Баща Синтев', moving: { numerator: 1, denominator: 3 },
            existing: { numerator: 1, denominator: 6 }, total: { numerator: 1, denominator: 2 },
        }],
        payouts: { count: 2, eur: 1234.5, kg: 80 },
        namesDiffer: false, idsUnlike: false, becomesDeceased: true, filledDetails: ['address', 'notes'], droppedDetails: ['phone'], planId: 'plan-1',
    };
    const fill = (text: string, params: Record<string, string>) =>
        Object.entries(params).reduce((out, [k, v]) => out.replace(`{${k}}`, v), text);

    /** Open the dialog on o2 and choose the entry that stays. */
    const open = () => {
        mount(true);
        fireEvent.click(within(document.getElementById('land-owner-o2')!).getByRole('button', { name: COPY.merge }));
        fireEvent.click(document.getElementById('land-owner-merge-into')!);
        // The likely duplicate is first, and tells itself apart from its namesake.
        const options = screen.getAllByRole('option');
        expect(options[0]).toHaveTextContent('Синт Синтев · с. Синтово · 99871.13.2 1/2');
        expect(options).toHaveLength(2);
        fireEvent.click(options[0]);
    };
    const confirm = () => document.getElementById('land-owner-merge-confirm') as HTMLButtonElement;

    beforeEach(() => { mergePlan = { data: PLAN }; api.apiPost.mockReset().mockResolvedValue({ id: 'o1' }); swrOptions.mockClear(); reread.mockClear(); });

    it('is offered only to somebody who may write', () => {
        mount(false);
        expect(screen.queryByRole('button', { name: COPY.merge })).toBeNull();
    });

    it('says what moves, what adds up, what stays behind and that it is final, and only then merges', async () => {
        open();
        const plan = document.getElementById('land-owner-merge-plan')!;
        for (const line of [
            fill(COPY.sharesLine, { list: '99871.13.2 1/4' }),
            fill(COPY.mergeInherits, { list: 'Баща Синтев 1/3' }),
            fill(COPY.mergeInheritOverlap, { name: 'Баща Синтев', existing: '1/6', moving: '1/3', total: '1/2' }),
            fill(COPY.mergeFilled, { list: `${COPY.address}, ${COPY.notes}` }),
            fill(COPY.mergePayouts, { count: '2', sums: '1,234.50 €, 80 kg' }),
            fill(COPY.mergeOverlap, { id: '99871.13.2', existing: '1/2', moving: '1/4', total: '3/4' }),
            COPY.mergeDeceased,
            fill(COPY.mergeDropped, { list: COPY.phone }),
            fill(COPY.mergeFinal, { name: 'синт синтев' }),
        ]) expect(plan).toHaveTextContent(line);
        expect(plan).not.toHaveTextContent(COPY.mergeNamesDiffer);
        // The plan on screen is always the chosen entry's own.
        expect(swrOptions).toHaveBeenLastCalledWith('/arenda/owners/o2/merge?into=o1', expect.objectContaining({ keepPreviousData: false }));
        expect(api.apiPost).not.toHaveBeenCalled();

        await act(async () => { fireEvent.click(confirm()); });
        expect(api.apiPost).toHaveBeenCalledWith('/api/t/acme/arenda/owners/o2/merge', { intoId: 'o1', planId: 'plan-1' });
        expect(document.getElementById('land-owner-merge-form')).toBeNull();
    });

    it('stays open until the register was read again, so «Дялове» never opens on the old list', async () => {
        open();
        let arrived = () => {};
        reread.mockImplementationOnce(() => new Promise<void>((done) => { arrived = done; }));
        await act(async () => { fireEvent.click(confirm()); });
        expect(document.getElementById('land-owner-merge-form')).not.toBeNull();
        await act(async () => { arrived(); });
        expect(document.getElementById('land-owner-merge-form')).toBeNull();
    });

    it('cannot be confirmed when it is refused, or while the plan is being read', () => {
        mergePlan = { error: { code: 'LAND_OWNER_MERGE_ID_DIFFERS', status: 400, message: 'two different owners' } };
        open();
        expect(screen.getByRole('alert')).toHaveTextContent('two different owners');
        expect(confirm()).toBeDisabled();
        mergePlan = { data: PLAN, isValidating: true };
        fireEvent.click(document.getElementById('land-owner-merge-into')!);
        fireEvent.click(screen.getAllByRole('option')[1]);
        expect(document.getElementById('land-owner-merge-plan')).toBeNull();
        expect(confirm()).toBeDisabled();
    });

    it('does not say there is nothing to move while details are copied', () => {
        const empty = { ...PLAN, shares: [], inherits: [], payouts: { count: 0, eur: 0, kg: 0 }, becomesDeceased: false, droppedDetails: [] };
        mergePlan = { data: empty };
        open();
        expect(document.getElementById('land-owner-merge-plan')).toHaveTextContent(fill(COPY.mergeFilled, { list: `${COPY.address}, ${COPY.notes}` }));
        expect(screen.queryByText(COPY.mergeNothing)).toBeNull();
        cleanup();
        mergePlan = { data: { ...empty, filledDetails: [] } };
        open();
        expect(screen.getByText(COPY.mergeNothing)).toBeInTheDocument();
    });

    it('stays open and says why when the merge itself is refused', async () => {
        api.apiPost.mockRejectedValue({ code: 'LAND_OWNER_NOT_FOUND', status: 404, message: 'not on the register' });
        open();
        await act(async () => { fireEvent.click(confirm()); });
        expect(screen.getByRole('alert')).toHaveTextContent('not on the register');
        // The merge may have gone through with its answer lost: the list is read again.
        expect(reread).toHaveBeenCalled();
        expect(confirm()).toBeEnabled();
    });
});
