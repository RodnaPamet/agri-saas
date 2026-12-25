/** @jest-environment jsdom */
/**
 * The harvest-output section is offered only where the server will act on it: a
 * finished harvest that has made no lot yet. The figures typed on an edit used to
 * be dropped without a word, and on a planned entry they created stock that did
 * not exist. The entry page's edit form is where the web records this: «Нов
 * запис» records a treatment.
 *
 * It asks for the FIELD, because that is what links the harvested lot to what
 * was used to grow it. The form sent none, so every web harvest traced to nothing.
 */
import { readCatalogue } from '../helpers/catalogue';
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import { restoreViewport, setViewport, type Viewport } from './viewport';
import { HarvestLotExistsError, HarvestLotStandsError } from '@/lib/offline/harvest-lot-exists';
import { JournalEntryModal } from '@/app/t/[tenantSlug]/(app)/journal/JournalEntryModal';

const mockAnswers: Record<string, { data?: unknown; error?: unknown }> = {};
const mockRequested: (string | null)[] = [];
const PARCELS = '/leases/parcel-options';

const messages = readCatalogue('en');
const MODAL = messages.journal.entryModal as unknown as Record<string, string>;

jest.mock('next/navigation', () => ({
    useRouter: () => ({
        push: jest.fn(), replace: jest.fn(), back: jest.fn(), forward: jest.fn(), refresh: jest.fn(), prefetch: jest.fn(),
    }),
    usePathname: () => '/t/acme/journal',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        mockRequested.push(key);
        const answer = key ? mockAnswers[key] : undefined;
        return { data: undefined, error: undefined, isLoading: false, mutate: jest.fn(), ...answer };
    },
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (path: string) => `/api/t/acme${path}`,
}));
jest.mock('@/lib/offline/use-offline-sync', () => ({
    useOfflineSync: () => ({ submit: jest.fn(async () => 'sent') }),
}));

const mount = (initial?: Record<string, unknown>, props: Record<string, unknown> = {}) => {
    const offlineSubmit = jest.fn(async (_req: { body: Record<string, unknown>; supersedes?: string; untouched?: string[]; harvestMade?: boolean }) => 'sent' as const);
    render(
        <NextIntlClientProvider locale="en" messages={messages}>
            <JournalEntryModal
                open
                setOpen={jest.fn()}
                tenantSlug="acme"
                initial={initial as never}
                onSaved={jest.fn()}
                offlineSubmit={offlineSubmit as never}
                {...props}
            />
        </NextIntlClientProvider>,
    );
    return offlineSubmit;
};
const HARVEST = {
    id: 'e1', version: 1, type: 'HARVEST', status: 'DONE', title: 'Combined', occurredAt: '2026-08-01T00:00:00.000Z', notes: '',
};
const note = () => document.getElementById('journal-harvest-no-stock');

beforeEach(() => {
    for (const k of Object.keys(mockAnswers)) delete mockAnswers[k];
    mockRequested.length = 0;
    mockAnswers['/items'] = { data: [{ id: 'wheat', name: 'Wheat', category: 'HARVESTED_PRODUCE' }] };
    mockAnswers[PARCELS] = {
        data: {
            parcels: [
                { id: 'p-north', name: '20688.13', locationId: 'l1', locationName: 'North block' },
                { id: 'p-south', name: '15655-19', locationId: 'l2', locationName: 'South block' },
            ],
        },
    };
});
afterEach(restoreViewport);

describe.each<[Viewport]>([['mobile'], ['desktop']])('harvest output in the entry form (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('an edit of a harvest that made its lot names it, and offers no field that would be dropped', async () => {
        const submit = mount({ ...HARVEST, harvestLot: { lotCode: 'WHEAT-1' } });
        expect(note()).toHaveTextContent('This harvest made lot WHEAT-1.');
        expect(document.getElementById('journal-harvest-section')).toBeNull();
        fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
        await waitFor(() => expect(submit).toHaveBeenCalled());
        expect(JSON.stringify(submit.mock.calls[0][0])).not.toContain('"harvest"');
    });

    it('a new harvest offers the section when Done, and says why not when Planned', async () => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        const pick = async (label: string, option: string) => {
            await u.click(screen.getByRole('combobox', { name: label }));
            await u.click(await screen.findByRole('option', { name: option }));
        };
        mount();
        await pick('Type', 'Harvest');
        await waitFor(() => expect(document.getElementById('journal-harvest-section')).not.toBeNull());
        expect(note()).toBeNull();

        await pick('Status', 'Planned');
        await waitFor(() => expect(note()).toHaveTextContent(MODAL.harvestOnlyWhenDone));
        expect(document.getElementById('journal-harvest-section')).toBeNull();
    });

    it('an entry whose lot is not known, or a farm without stock keeping, is offered nothing', () => {
        const { unmount } = render(<></>);
        mount(HARVEST);
        expect(document.getElementById('journal-harvest-section')).toBeNull();
        expect(note()).toBeNull();
        unmount();
        mount({ ...HARVEST, id: 'e2', harvestLot: null }, { inventoryEnabled: false });
        expect(document.getElementById('journal-harvest-section')).toBeNull();
    });

    it('an entry that is not a harvest gets no such line', () => {
        mount({ ...HARVEST, type: 'ACTIVITY' });
        expect(note()).toBeNull();
        expect(screen.queryByText(MODAL.harvestOnlyWhenDone)).toBeNull();
    });

    it.each([
        ['a new harvest', undefined],
        ['a harvest recorded without its stock', { ...HARVEST, harvestLot: null }],
    ])('sends the field with the stock of %s', async (_name, initial) => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        const pick = async (label: string, option: string | RegExp) => {
            await u.click(screen.getByRole('combobox', { name: label }));
            await u.click(await screen.findByRole('option', { name: option }));
        };
        const submit = mount(initial);
        if (!initial) {
            // Not a harvest yet, so the farm's fields are not read.
            expect(mockRequested).not.toContain(PARCELS);
            fireEvent.change(document.getElementById('journal-entry-title')!, { target: { value: 'Combined' } });
            await pick('Type', 'Harvest');
        }
        await pick(MODAL.harvestedItemAria, 'Wheat');
        fireEvent.change(document.getElementById('journal-harvest-qty')!, { target: { value: '400' } });
        await pick(MODAL.harvestParcel, /15655-19/);
        fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
        await waitFor(() => expect(submit).toHaveBeenCalled());
        const sent = submit.mock.calls[0][0];
        expect(sent.body.harvest).toMatchObject({ itemId: 'wheat', quantity: 400, parcelId: 'p-south' });
        // An ordinary later edit must not replace the one that makes the lot;
        // the same harvest filled in again may. A create replaces nothing.
        expect(sent.supersedes).toBe(initial ? 'journal-harvest:e1' : undefined);
    });

    it('an ordinary edit still replaces an earlier unsent one', async () => {
        const submit = mount({ ...HARVEST, harvestLot: null });
        fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
        await waitFor(() => expect(submit).toHaveBeenCalled());
        expect(submit.mock.calls[0][0]).toMatchObject({ supersedes: 'journal-entry:e1' });
    });

    it('refuses a harvest that is only half filled in, and names what is missing', async () => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        const pick = async (label: string, option: string | RegExp) => {
            await u.click(screen.getByRole('combobox', { name: label }));
            await u.click(await screen.findByRole('option', { name: option }));
        };
        const save = () => fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
        const alert = () => document.getElementById('journal-entry-error');
        const setOpen = jest.fn();
        const submit = mount({ ...HARVEST, harvestLot: null }, { setOpen });
        const qty = document.getElementById('journal-harvest-qty')!;

        // The amount and the field, but no product: this was saved without them.
        fireEvent.change(qty, { target: { value: '4000' } });
        await pick(MODAL.harvestParcel, /15655-19/);
        save();
        await waitFor(() => expect(alert()).toHaveTextContent(`${MODAL.harvestNeedsItem} ${MODAL.harvestOrClear}`));

        await pick(MODAL.harvestedItemAria, 'Wheat');
        await waitFor(() => expect(alert()).toBeNull());
        fireEvent.change(qty, { target: { value: '0' } });
        save();
        await waitFor(() => expect(alert()).toHaveTextContent(MODAL.harvestNeedsQuantity));
        expect(submit).not.toHaveBeenCalled();
        expect(setOpen).not.toHaveBeenCalled();

        fireEvent.change(qty, { target: { value: '4000' } });
        save();
        await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
        expect(submit.mock.calls[0][0].body.harvest).toMatchObject({ itemId: 'wheat', quantity: 4000 });
    });

    it('shows the field the server knows, and an untouched section still saves without a harvest', async () => {
        const submit = mount({ ...HARVEST, harvestLot: null, harvestParcelId: 'p-north' });
        expect(document.getElementById('journal-harvest-parcel')).toHaveTextContent('20688.13');
        fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
        await waitFor(() => expect(submit).toHaveBeenCalled());
        expect(submit.mock.calls[0][0].body).not.toHaveProperty('harvest');
    });

    it('choosing the known field again keeps it: the box never shows a field that is not saved', async () => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        const box = () => document.getElementById('journal-harvest-parcel')!;
        const pickField = async (name: RegExp) => {
            await u.click(screen.getByRole('combobox', { name: MODAL.harvestParcel }));
            await u.click(await screen.findByRole('option', { name }));
        };
        mount({ ...HARVEST, harvestLot: null, harvestParcelId: 'p-north' });
        await pickField(/20688\.13/);
        expect(box()).toHaveTextContent('20688.13');
        // Another field can still be picked, and clearing that one returns to the known one.
        await pickField(/15655-19/);
        expect(box()).toHaveTextContent('15655-19');
        await pickField(/15655-19/);
        expect(box()).toHaveTextContent('20688.13');
    });

    it('says to withdraw the harvest first when the entry stops being one, and not once it is withdrawn', async () => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        const plan = async () => {
            await u.click(screen.getByRole('combobox', { name: 'Status' }));
            await u.click(await screen.findByRole('option', { name: 'Planned' }));
        };
        const submit = mount({ ...HARVEST, harvestLot: { lotCode: 'WHEAT-1', withdrawnAt: null } });
        submit.mockRejectedValueOnce(new HarvestLotStandsError('Withdraw the harvest first.', 'WHEAT-1'));
        await plan();
        await waitFor(() => expect(note()).toHaveTextContent(MODAL.harvestLotStands.replace('{code}', 'WHEAT-1')));
        fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
        expect(await screen.findByText('Withdraw the harvest first.')).toBeInTheDocument();
        cleanup();

        mount({ ...HARVEST, harvestLot: { lotCode: 'WHEAT-1', withdrawnAt: '2026-08-02T00:00:00.000Z' } });
        // The way back: the real harvest may be recorded here.
        expect(note()).toHaveTextContent(MODAL.harvestLotWithdrawn.replace('{code}', 'WHEAT-1'));
        expect(document.getElementById('journal-harvest-section')).not.toBeNull();
        await plan();
        expect(note()).toHaveTextContent(MODAL.harvestOnlyWhenDone);
        cleanup();

        // With no stock kept the server lets it go, so nothing is asked.
        mount({ ...HARVEST, harvestLot: { lotCode: 'WHEAT-1', withdrawnAt: null } }, { inventoryEnabled: false });
        await plan();
        expect(note()).not.toHaveTextContent(MODAL.harvestLotStands.replace('{code}', 'WHEAT-1'));
    });

    it('tells the outbox what the person left alone, and whether the harvest is in stock', async () => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        const sent = async (initial: Record<string, unknown>, props = {}, act = async () => {}) => {
            const submit = mount({ ...HARVEST, status: 'PLANNED', harvestLot: null, ...initial }, props);
            fireEvent.change(document.getElementById('journal-entry-title')!, { target: { value: 'Corrected' } });
            await act();
            fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
            await waitFor(() => expect(submit).toHaveBeenCalled());
            const { untouched, harvestMade } = submit.mock.calls[0][0];
            cleanup();
            return { untouched, harvestMade };
        };
        expect(await sent({})).toEqual({ untouched: ['type', 'status', 'occurredAt'], harvestMade: false });
        const chooseDone = async () => {
            await u.click(screen.getByRole('combobox', { name: 'Status' }));
            await u.click(await screen.findByRole('option', { name: 'Done' }));
        };
        expect((await sent({}, {}, chooseDone)).untouched).toEqual(['type', 'occurredAt']);
        // What the assistant filled in was asked for, though nobody touched the box.
        expect((await sent({}, { filled: true })).untouched).toEqual([]);
        expect((await sent({ status: 'DONE', harvestLot: { lotCode: 'W', withdrawnAt: null } })).harvestMade).toBe(true);
        expect((await sent({ harvestLot: { lotCode: 'W', withdrawnAt: '2026-08-02' } })).harvestMade).toBe(false);
    });

    it('a lot made meanwhile: says so, drops the section, and saves the rest', async () => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        const submit = mount({ ...HARVEST, harvestLot: null });
        submit.mockRejectedValueOnce(new HarvestLotExistsError('This harvest already has a lot.', 'WHEAT-9'));
        await u.click(screen.getByRole('combobox', { name: MODAL.harvestedItemAria }));
        await u.click(await screen.findByRole('option', { name: 'Wheat' }));
        fireEvent.change(document.getElementById('journal-harvest-qty')!, { target: { value: '400' } });
        const save = () => fireEvent.submit(document.getElementById('journal-entry-form') as HTMLFormElement);
        save();
        expect(await screen.findByText('This harvest already has a lot.')).toBeInTheDocument();
        expect(document.getElementById('journal-harvest-section')).toBeNull();
        expect(note()).toHaveTextContent('This harvest made lot WHEAT-9.');

        save();
        await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
        expect(submit.mock.calls[1][0].body).not.toHaveProperty('harvest');
    });

    it('says so when the fields could not be loaded, instead of offering an empty list', async () => {
        const u = userEvent.setup({ pointerEventsCheck: 0 });
        mockAnswers[PARCELS] = { error: new Error('offline') };
        mount();
        await u.click(screen.getByRole('combobox', { name: 'Type' }));
        await u.click(await screen.findByRole('option', { name: 'Harvest' }));
        expect(await screen.findByText(MODAL.harvestParcelsFailed)).toBeInTheDocument();
        expect(screen.queryByText(MODAL.harvestParcelEmpty)).toBeNull();
    });
});
