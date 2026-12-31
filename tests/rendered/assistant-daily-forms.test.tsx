/**
 * The day's records open filled from what the assistant prepared (#3903), and
 * what a form cannot take is said and not dropped.
 */
import * as React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';

const post = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiPost: (...args: unknown[]) => post(...args),
}));
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => window.location.pathname,
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (path: string) => `/api/t/acme${path}`,
    useTenantHref: () => (path: string) => `/t/acme${path}`,
    useTenantContext: () => ({ permissions: { canWrite: true }, tenantSlug: 'acme', availableModules: [] }),
}));
const swr: Record<string, unknown> = {
    '/items': [
        { id: 'item-1', name: 'Тест Препарат', category: 'PESTICIDE' },
        { id: 'item-2', name: 'Тест Тор', category: 'FERTILIZER' },
    ],
    '/units?measure=RATE': [{ id: 'unit-1', symbol: 'л/дка' }],
};
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({ data: key ? swr[key] : undefined, isLoading: false, mutate: jest.fn() }),
}));

import { AddCropSeasonModal } from '@/app/t/[tenantSlug]/(app)/parcels/[parcelId]/AddCropSeasonModal';
import { AddWeedObservationModal } from '@/app/t/[tenantSlug]/(app)/parcels/[parcelId]/AddWeedObservationModal';
import { CostEntryFormModal } from '@/app/t/[tenantSlug]/(app)/grain/costs/CostEntryFormModal';
import { CreateOfferModal } from '@/app/t/[tenantSlug]/(app)/exchange/CreateOfferModal';
import { DeliveryDialog } from '@/app/t/[tenantSlug]/(app)/inventory/DeliveryDialog';
import { TreatmentEntryModal } from '@/app/t/[tenantSlug]/(app)/journal/TreatmentEntryModal';
import { TooltipProvider } from '@/components/ui/tooltip';
import { takeDailyStart, takeFormStart, writeDailyStart, writeFormStart } from '@/lib/assistant/form-start';
import messages from '../../messages/en/app.json';
import { restoreViewport, setViewport } from './viewport';

const NOTICE = 'filled-by-assistant';

function mount(form: React.ReactElement) {
    return render(
        <NextIntlClientProvider locale="en" messages={messages}>
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <TooltipProvider>{form}</TooltipProvider>
            </QueryClientProvider>
        </NextIntlClientProvider>,
    );
}
/** Every value a person sees in a field or on a picker. */
const shown = () => [
    ...[...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea')].map((f) => f.value),
    ...[...document.querySelectorAll('button')].map((b) => b.textContent ?? ''),
];

beforeEach(() => {
    setViewport('desktop');
    window.sessionStorage.clear();
    window.history.replaceState(null, '', '/t/acme/grain/costs');
    post.mockReset().mockResolvedValue({});
    global.fetch = jest.fn(async () => new Response('[]')) as unknown as typeof fetch;
});
afterEach(() => restoreViewport());

describe('what waits for a page', () => {
    it('is taken by its own form, once, and by no other', () => {
        expect(writeDailyStart('acme', 'cost', { category: 'FUEL', amount: 5 })).toBe('/t/acme/grain/costs');
        expect(takeDailyStart('task')).toBeNull();
        // A page form's reader does not know this draft, and must leave it.
        expect(takeFormStart('contract')).toBeNull();
        expect(takeDailyStart('cost')).toEqual({ category: 'FUEL', amount: 5 });
        expect(takeDailyStart('cost')).toBeNull();
    });

    it('is not taken on another page, nor from a page form', () => {
        writeDailyStart('acme', 'listing', { side: 'SELL' });
        expect(takeDailyStart('listing')).toBeNull();
        writeFormStart('acme', { form: 'season', web: '/planning/seasons', name: 'С' });
        expect(takeDailyStart('cost')).toBeNull();
        window.history.replaceState(null, '', '/t/acme/planning/seasons');
        expect(takeFormStart('season')).not.toBeNull();
    });
});

it('an expense', async () => {
    mount(
        <CostEntryFormModal
            open
            setOpen={jest.fn()}
            tenantSlug="acme"
            start={{ category: 'FUEL', amount: 120.5, incurredOn: '2026-05-01', supplier: 'Тест ООД', description: 'Нафта' }}
        />,
    );
    expect(await screen.findByTestId(NOTICE)).toBeInTheDocument();
    await waitFor(() => expect(shown()).toEqual(expect.arrayContaining(['120.5', 'Тест ООД', 'Нафта'])));
    expect(global.fetch).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'POST' }));
});

it('a listing', () => {
    mount(
        <CreateOfferModal
            open
            setOpen={jest.fn()}
            onCreated={jest.fn()}
            publicProfileEnabled={false}
            start={{ side: 'BUY', commodity: 'wheat', quantityTonnes: 40, pricePerTonne: 210, description: 'Хлебна' }}
        />,
    );
    expect(screen.getByTestId(NOTICE)).toBeInTheDocument();
    expect(shown()).toEqual(expect.arrayContaining(['40', '210', 'Хлебна']));
    expect(post).not.toHaveBeenCalled();
});

const DELIVERY = {
    open: true,
    setOpen: jest.fn(),
    units: [
        { id: 'u-l', key: 'l', symbol: 'л', measure: 'VOLUME' },
        { id: 'u-kg', key: 'kg', symbol: 'кг', measure: 'MASS' },
    ],
    categoryOptions: [{ value: 'PESTICIDE', label: 'Препарати' }],
    locationOptions: [],
    costsAvailable: false,
};
const PRODUCTS = [{ id: 'i1', name: 'Тест Препарат', defaultUnit: { id: 'u-l', key: 'l', symbol: 'л' } }];

it('a delivery of a product the farm has, sent only when the person saves it', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    mount(
        <DeliveryDialog
            {...DELIVERY}
            products={PRODUCTS}
            onSave={onSave}
            start={{ productName: 'тест препарат', quantity: 20, unitLabel: 'l', totalCostAmount: 300, supplier: 'Тест' }}
        />,
    );
    await waitFor(() => expect(shown()).toEqual(expect.arrayContaining(['20', '300', 'Тест'])));
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.submit(document.getElementById('delivery-form') as HTMLFormElement);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ itemId: 'i1', quantity: 20, unitId: 'u-l', totalCostAmount: 300 });
});

it('a delivery whose purchase is in the costs already does not record it again (#3899)', async () => {
    const onSave = jest.fn().mockResolvedValue(undefined);
    mount(
        <DeliveryDialog
            {...DELIVERY}
            costsAvailable
            products={PRODUCTS}
            onSave={onSave}
            start={{ productName: 'Тест Препарат', quantity: 20, unitLabel: 'l', totalCostAmount: 300, inCosts: true }}
        />,
    );
    expect(await screen.findByText(messages.inventory.purchaseAlreadyRecorded)).toBeInTheDocument();
    fireEvent.submit(document.getElementById('delivery-form') as HTMLFormElement);
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('recordPurchase');
});

it('a delivery says a unit the product cannot be counted in', async () => {
    mount(
        <DeliveryDialog
            {...DELIVERY}
            products={PRODUCTS}
            onSave={jest.fn()}
            start={{ productName: 'Тест Препарат', quantity: 5, unitLabel: 'kg' }}
        />,
    );
    await waitFor(() => expect(screen.getByTestId(NOTICE)).toHaveTextContent('Not filled in: кг.'));
});

it('what was heard is there before the products are, and is not written over', async () => {
    const start = { productName: 'Тест Препарат', quantity: 20, unitLabel: 'l' };
    const form = (products?: typeof PRODUCTS) => (
        <NextIntlClientProvider locale="en" messages={messages}>
            <TooltipProvider>
                <DeliveryDialog {...DELIVERY} products={products} onSave={jest.fn()} start={start} />
            </TooltipProvider>
        </NextIntlClientProvider>
    );
    const { rerender } = render(form());
    await waitFor(() => expect(shown()).toContain('20'));
    fireEvent.change(screen.getByDisplayValue('20'), { target: { value: '25' } });
    rerender(form(PRODUCTS));
    await waitFor(() => expect(shown().join()).toContain('Тест Препарат'));
    expect(shown()).toContain('25');
});

const TREATMENT = { open: true, setOpen: jest.fn(), offlineSubmit: jest.fn(), onSaved: jest.fn() };

it('a treatment, with the product and the dose unit found by their names', async () => {
    mount(
        <TreatmentEntryModal
            {...TREATMENT}
            start={{
                kind: 'SPRAY',
                occurredOn: '2026-05-01',
                productName: 'тест препарат',
                doseValue: 0.2,
                doseUnitLabel: 'л / дка',
                targetNote: 'ръжда',
                phenophase: 'Братене (BBCH 25)',
                chosenParcels: [{ id: 'p1', label: 'Парцел 1', crop: 'Wheat' }],
            }}
        />,
    );
    await waitFor(() => expect(shown()).toEqual(expect.arrayContaining(['Тест Препарат', '0.2', 'л/дка', 'ръжда', 'Братене (BBCH 25)'])));
    expect(screen.getByTestId(NOTICE)).not.toHaveTextContent('Not filled in');
});

it('a spray whose pest was not said says that field is empty', async () => {
    mount(
        <TreatmentEntryModal
            {...TREATMENT}
            start={{
                kind: 'SPRAY',
                occurredOn: '2026-05-01',
                productName: 'Тест Препарат',
                doseValue: 0.2,
                doseUnitLabel: 'л/дка',
                chosenParcels: [{ id: 'p1', label: 'Парцел 1', crop: 'Wheat' }],
            }}
        />,
    );
    await waitFor(() => expect(screen.getByTestId(NOTICE)).toHaveTextContent(/Not filled in: [^,.]+\.$/));
    expect(document.querySelector<HTMLInputElement>('#treatment-pest')?.value).toBe('');
});

it('a treatment keeps a dose typed before the products came', async () => {
    const { '/items': items } = swr;
    swr['/items'] = undefined;
    const start = { kind: 'SPRAY', productName: 'Тест Препарат', doseValue: 0.2 };
    const form = () => (
        <NextIntlClientProvider locale="en" messages={messages}>
            <TooltipProvider>
                <TreatmentEntryModal {...TREATMENT} start={start} />
            </TooltipProvider>
        </NextIntlClientProvider>
    );
    const { rerender } = render(form());
    fireEvent.change(await screen.findByDisplayValue('0.2'), { target: { value: '0.35' } });
    swr['/items'] = items;
    rerender(form());
    await waitFor(() => expect(shown()).toContain('Тест Препарат'));
    expect(shown()).toContain('0.35');
});

it('a treatment says what it has no place for', async () => {
    mount(
        <TreatmentEntryModal
            {...TREATMENT}
            start={{
                kind: 'FERTILIZE',
                fertilizerName: 'Непознат тор',
                doseValue: 20,
                doseUnitLabel: 'торби',
                phenophase: 'братене',
                chosenParcels: [
                    { id: 'p1', label: 'Парцел 1', crop: 'Wheat' },
                    { id: 'p2', label: 'Парцел 2', crop: 'Barley' },
                ],
            }}
        />,
    );
    await waitFor(() =>
        expect(screen.getByTestId(NOTICE)).toHaveTextContent(
            'Not filled in: Непознат тор, торби, Парцел 1, Парцел 2.',
        ),
    );
});

it('what a field grew', async () => {
    mount(
        <AddCropSeasonModal
            open
            setOpen={jest.fn()}
            parcelId="p1"
            onSaved={jest.fn()}
            options={[{ value: 'Wheat', label: 'Пшеница', meta: { season: '' } }]}
            start={{ year: 2025, cropType: 'Wheat', yieldKgPerDca: 520, harvestedOn: '2025-07-10', notes: 'добра година' }}
        />,
    );
    expect(shown()).toEqual(expect.arrayContaining(['2025', '520', 'добра година']));
    fireEvent.click(screen.getByRole('button', { name: messages.ag.parcelHistory.save }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0].slice(0, 2)).toEqual([
        '/api/t/acme/agro/parcels/p1/crop-seasons',
        { year: 2025, cropType: 'Wheat', yieldKgPerDca: 520, harvestedAt: '2025-07-10T00:00:00.000Z', notes: 'добра година' },
    ]);
});

it('weeds, those of the list ticked and the rest as they were said', async () => {
    mount(
        <AddWeedObservationModal
            open
            setOpen={jest.fn()}
            parcelId="p1"
            onSaved={jest.fn()}
            options={[{ value: 'Avena fatua', label: 'Див овес', meta: { group: '' } }]}
            start={{ weeds: ['Avena fatua', 'паламида'], observedOn: '2026-05-01', notes: 'в ниското' }}
        />,
    );
    fireEvent.click(screen.getByRole('button', { name: messages.ag.parcelHistory.save }));
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({
        observedAt: '2026-05-01T00:00:00.000Z',
        weeds: ['Avena fatua', 'паламида'],
        notes: 'в ниското',
    });
});

it('weeds: pressed again after a lost answer is the same record', async () => {
    post.mockRejectedValueOnce(new Error('lost'));
    mount(
        <AddWeedObservationModal open setOpen={jest.fn()} parcelId="p1" onSaved={jest.fn()} options={[]} start={{ weeds: ['паламида'] }} />,
    );
    const save = () => fireEvent.click(screen.getByRole('button', { name: messages.ag.parcelHistory.save }));
    save();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await waitFor(() => {
        save();
        expect(post).toHaveBeenCalledTimes(2);
    });
    const [first, second] = post.mock.calls;
    expect(first[3].headers['Idempotency-Key']).toBeTruthy();
    expect(second).toEqual(first);
});

describe('an expense is recorded once', () => {
    const start = { category: 'FUEL', amount: 120.5, incurredOn: '2026-05-01' };
    const sent = () =>
        (global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'POST' || init?.method === 'PATCH');
    const save = () => fireEvent.submit(document.querySelector('form') as HTMLFormElement);
    const reply = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => body, headers: new Map() });

    it('after a lost answer', async () => {
        global.fetch = jest.fn(async (_url: string, init?: RequestInit) => {
            if (init?.method === 'POST') throw new Error('lost');
            return reply([]);
        }) as unknown as typeof fetch;
        mount(<CostEntryFormModal open setOpen={jest.fn()} tenantSlug="acme" start={start} />);
        await waitFor(() => expect(shown()).toContain('120.5'));
        save();
        await screen.findByText('lost');
        save();
        await waitFor(() => expect(sent()).toHaveLength(2));
        const [a, b] = sent().map(([, init]) => init.headers['Idempotency-Key']);
        expect(a).toBeTruthy();
        expect(b).toBe(a);
    });

    it('after its invoice was refused, with what was corrected since', async () => {
        const setOpen = jest.fn();
        let refuse = true;
        global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
            if (url.endsWith('/invoice')) return refuse ? reply({}, false) : reply({});
            return reply(init?.method ? { id: 'cost-1' } : []);
        }) as unknown as typeof fetch;
        mount(<CostEntryFormModal open setOpen={setOpen} tenantSlug="acme" start={start} />);
        await waitFor(() => expect(shown()).toContain('120.5'));
        const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
        fireEvent.change(picker, { target: { files: [new File(['x'], 'f.pdf', { type: 'application/pdf' })] } });
        save();
        await waitFor(() => expect(sent()).toHaveLength(2));
        await waitFor(() => expect(document.getElementById('cost-form-error')).not.toBeNull());
        expect(setOpen).not.toHaveBeenCalled();
        refuse = false;
        fireEvent.change(screen.getByDisplayValue('120.5'), { target: { value: '130' } });
        save();
        await waitFor(() => expect(setOpen).toHaveBeenCalledWith(false));
        expect(sent().map(([url, init]) => `${init.method} ${url}`)).toEqual([
            'POST /api/t/acme/grain/costs',
            'POST /api/t/acme/grain/costs/cost-1/invoice',
            'PATCH /api/t/acme/grain/costs/cost-1',
            'POST /api/t/acme/grain/costs/cost-1/invoice',
        ]);
        expect(JSON.parse(sent()[2][1].body)).toMatchObject({ amount: 130 });
    });
});
