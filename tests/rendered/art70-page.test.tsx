/**
 * «Заявление по чл. 70» (#3636): what the paper leaves empty is on the page in
 * plain sight before the download, taking part is never assumed, and what is
 * sent is exactly what was marked. Copy comes from the real catalogue through
 * the project-wide next-intl mock. Synthetic names only.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/rent/art70',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
let mockCanExport = true;
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme' }),
    usePermissions: () => ({ reports: { export: mockCanExport } }),
}));

import { upcomingFarmingYear, type Art70Data } from '@/lib/arenda/art70';
import { farmToday } from '@/lib/calendar-day-key';

const YEAR = upcomingFarmingYear(farmToday());
const contract = { leaseId: 'l1', lessorName: 'Синт Наемодател', kind: 'ARENDA' as const, number: '12/2024', startsOn: '2024-10-01', endsOn: '2034-09-30', registered: true, entryNumber: '55', entryDate: '2024-10-08' };
const DATA: Art70Data = {
    farmingYear: YEAR,
    applicant: { name: 'Синт Стопанство', eik: null, street: null, settlement: 'с. Синтово', municipality: 'Синт', oblast: 'Синтска', egnWithheld: false },
    settlements: [
        { ekatte: '99871', name: 'с. Синтово', landUsePending: false, filed: null, properties: [
            { propertyId: 'p1', cadastralId: '99871.1.1', areaDca: 12.5, landUse: 'Нива', contracts: [contract], gaps: [] },
            { propertyId: 'p2', cadastralId: '99871.1.2', areaDca: null, landUse: 'Пасище', contracts: [{ ...contract, number: null }], gaps: [
                { reason: 'NO_AREA', lessorName: null }, { reason: 'NO_CONTRACT_NUMBER', lessorName: 'Синт Наемодател' },
            ] },
        ] },
        { ekatte: '99872', name: null, landUsePending: true, filed: null, properties: [
            { propertyId: 'p3', cadastralId: '99872.4.4', areaDca: 7, landUse: null, contracts: [contract], gaps: [] },
        ] },
    ],
    contractsWithoutProperties: [{ leaseId: 'l9', lessorName: 'Синт Несвързан', parcelName: 'SYNTH-70' }],
    propertiesWithoutContract: ['99871.1.4', '99871.1.20'],
    truncated: false,
    leaseCap: 2000,
};

let served: unknown = DATA;
let failed: Error | undefined;
const mutate = jest.fn();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: served, isLoading: false, error: failed, mutate }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { setViewport, restoreViewport } from './viewport';
import { Art70Client } from '@/app/t/[tenantSlug]/(app)/rent/art70/Art70Client';

const COPY = readCatalogue('en').ag.art70;
const fetchMock = jest.fn();
const realFetch = global.fetch;

const mount = (canWrite = true) => render(<TooltipProvider delayDuration={0}><Art70Client canWrite={canWrite} /></TooltipProvider>);
const download = () => document.getElementById('art70-download') as HTMLButtonElement | null;
const mark = (parcel: string, choice: string) =>
    fireEvent.click(within(screen.getByRole('radiogroup', { name: COPY.choiceFor.replace('{parcel}', parcel) })).getByRole('radio', { name: choice }));
const pick = (id: string, option: string | RegExp) => {
    fireEvent.click(document.getElementById(id)!);
    fireEvent.click(screen.getByRole('option', { name: option }));
};
const press = async () => { await act(async () => { fireEvent.click(download()!); }); };

beforeEach(() => {
    served = DATA;
    failed = undefined;
    mockCanExport = true;
    mutate.mockClear();
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    setViewport('desktop');
});
afterEach(() => { restoreViewport(); global.fetch = realFetch; });

describe('before the download', () => {
    it('says in plain sight what stays empty', () => {
        mount();
        for (const line of [COPY.handEgn, COPY.handEik, COPY.handAddress, COPY.handAlways, COPY.handColumns, COPY.beforePasture]) {
            expect(screen.getByText(line)).toBeVisible();
        }
        // The farm's name and this землище's are known.
        expect(screen.queryByText(COPY.handName)).toBeNull();
        expect(screen.queryByText(COPY.handSettlement.replace('{ekatte}', '99871'))).toBeNull();
        const row = screen.getByText('99871.1.2').closest('tr')!;
        expect(row).toHaveTextContent(COPY.gapNoArea);
        expect(row).toHaveTextContent(COPY.gapNoContractNumber);
        expect(screen.getByText('99871.1.1').closest('tr')).not.toHaveTextContent(COPY.gapNoArea);
    });

    it('shows the land use, and says when it is still being read', () => {
        mount();
        expect(screen.getByText('99871.1.1').closest('tr')).toHaveTextContent('Нива');
        expect(screen.queryByText(COPY.landUsePending)).toBeNull();
        pick('art70-settlement', /99872/);
        expect(screen.getByText(COPY.landUsePending)).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: COPY.landUseRetry }));
        expect(mutate).toHaveBeenCalled();
    });

    it('names a contract that can be on no application, and an unnamed землище', () => {
        mount();
        expect(document.getElementById('art70-unlinked')).toHaveTextContent('Синт Несвързан, SYNTH-70');
        pick('art70-settlement', /99872/);
        expect(screen.getByText(COPY.handSettlement.replace('{ekatte}', '99872'))).toBeVisible();
        expect(screen.queryByText('99871.1.1')).toBeNull();
    });

    it('names the parcels without a contract, and says how many it did not list', () => {
        mount();
        expect(document.getElementById('art70-uncontracted')).toHaveTextContent('99871.1.4, 99871.1.20');
        cleanup();
        served = { ...DATA, propertiesWithoutContract: Array.from({ length: 62 }, (_, i) => `99871.9.${i + 1}`) };
        mount();
        expect(document.getElementById('art70-uncontracted')).toHaveTextContent(/99871\.9\.60 and 2 more$/);
        cleanup();
        served = { ...DATA, propertiesWithoutContract: [] };
        mount();
        expect(document.getElementById('art70-uncontracted')).toBeNull();
    });

    it('marks no parcel for the farmer, and waits for each', () => {
        mount();
        expect(screen.queryAllByRole('radio', { checked: true })).toHaveLength(0);
        expect(download()).toBeDisabled();
        mark('99871.1.1', COPY.choiceWish);
        expect(download()).toBeDisabled();
        expect(document.getElementById('art70-unsaid')).toHaveTextContent('1 parcel');
        mark('99871.1.2', COPY.choiceLeaveOut);
        expect(download()).toBeEnabled();
        // With everything left out there is nothing to apply for.
        mark('99871.1.1', COPY.choiceLeaveOut);
        expect(download()).toBeDisabled();
        expect(screen.getByText(COPY.nothingChosen)).toBeVisible();
    });

    it('forgets the choices with the year they were about', () => {
        mount();
        fireEvent.click(document.getElementById('art70-all-wish')!);
        expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(2);
        served = { ...DATA, farmingYear: YEAR - 1 };
        pick('art70-year', `${YEAR - 1}/${YEAR}`);
        expect(screen.queryAllByRole('radio', { checked: true })).toHaveLength(0);
        expect(screen.getByText('99871.1.1')).toBeInTheDocument();
    });

    it('never shows another year\'s parcels, and says when it could not load', () => {
        served = { ...DATA, farmingYear: YEAR - 1 };
        failed = new Error('down');
        mount();
        expect(screen.queryByText('99871.1.1')).toBeNull();
        expect(screen.getAllByText(COPY.loadFailed).length).toBeGreaterThan(0);
        expect(download()).toBeNull();
    });

    it('offers no download to a role that may not export', () => {
        mockCanExport = false;
        mount();
        expect(screen.getByText('99871.1.1')).toBeInTheDocument();
        expect(download()).toBeNull();
    });
});

describe('the download', () => {
    it('sends the choices of this землище only, as marked', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 500, headers: new Headers(), json: async () => ({}) });
        mount();
        fireEvent.click(document.getElementById('art70-all-not-wish')!);
        mark('99871.1.1', COPY.choiceWish);
        await press();
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/t/acme/arenda/art70/pdf');
        expect(JSON.parse(init.body)).toEqual({
            farmingYear: YEAR,
            ekatte: '99871',
            choices: [{ propertyId: 'p1', choice: 'WISH' }, { propertyId: 'p2', choice: 'NOT_WISH' }],
        });
        expect(screen.getByRole('alert')).toHaveTextContent(COPY.downloadFailed);
        expect(mutate).not.toHaveBeenCalled();
    });

    it('says the server\'s reason, and reads the register again when it changed', async () => {
        fetchMock.mockResolvedValue({
            ok: false, status: 400, headers: new Headers(),
            json: async () => ({ error: { code: 'ART70_REGISTER_CHANGED', message: 'It changed.' } }),
        });
        mount();
        fireEvent.click(document.getElementById('art70-all-wish')!);
        await press();
        expect(screen.getByRole('alert')).toHaveTextContent('It changed.');
        expect(mutate).toHaveBeenCalledTimes(1);
    });
});

describe('«Подадох го» (#4098)', () => {
    const FILED: NonNullable<Art70Data['settlements'][number]['filed']> = {
        filingId: 'f1', filedOn: `${YEAR}-07-05`, changes: [],
        choices: [{ propertyId: 'p1', choice: 'WISH' }, { propertyId: 'p2', choice: 'NOT_WISH' }],
    };
    const withFiled = (filed: typeof FILED) => { served = { ...DATA, settlements: [{ ...DATA.settlements[0], filed }, DATA.settlements[1]] }; };
    const markFiled = () => document.getElementById('art70-mark-filed') as HTMLButtonElement | null;
    const card = () => document.getElementById('art70-filed');

    it('waits for every choice, sends them with the day, and reads the page again', async () => {
        fetchMock.mockResolvedValue({ ok: true, status: 201, headers: new Headers(), json: async () => ({ filingId: 'f1' }), text: async () => '{"filingId":"f1"}' });
        mount();
        expect(card()).toBeNull();
        expect(markFiled()).toBeDisabled();
        fireEvent.click(document.getElementById('art70-all-wish')!);
        await act(async () => { fireEvent.click(markFiled()!); });
        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/api/t/acme/arenda/art70/filings');
        expect(JSON.parse(init.body)).toEqual({
            farmingYear: YEAR, ekatte: '99871', filedOn: farmToday(),
            choices: [{ propertyId: 'p1', choice: 'WISH' }, { propertyId: 'p2', choice: 'WISH' }],
        });
        expect(mutate).toHaveBeenCalled();
    });

    it('shows the server\'s reason when it was not marked', async () => {
        fetchMock.mockResolvedValue({ ok: false, status: 400, headers: new Headers(), json: async () => ({ error: { code: 'ART70_FILED_ON_INVALID', message: 'Not that day.' } }) });
        mount();
        fireEvent.click(document.getElementById('art70-all-wish')!);
        await act(async () => { fireEvent.click(markFiled()!); });
        expect(document.getElementById('art70-mark')).toHaveTextContent('Not that day.');
        expect(mutate).not.toHaveBeenCalled();
    });

    it('starts from what was handed in, and says when nothing differs', () => {
        withFiled(FILED);
        mount();
        expect(screen.getAllByRole('radio', { checked: true })).toHaveLength(2);
        expect(download()).toBeEnabled();
        expect(card()).toHaveTextContent(COPY.changesNone);
        expect(card()).toHaveTextContent(COPY.changesOwner);
        // Their own choice wins over it.
        mark('99871.1.1', COPY.choiceLeaveOut);
        mark('99871.1.2', COPY.choiceLeaveOut);
        expect(download()).toBeDisabled();
    });

    it('lists what changed since, and until when it counts', () => {
        withFiled({ ...FILED, changes: [
            { cadastralId: '99871.1.1', kind: 'AREA', was: '12.5', now: '10' },
            { cadastralId: '99871.1.2', kind: 'CONTRACT_GONE', was: '12/2024', now: null },
            { cadastralId: '99871.1.2', kind: 'CONTRACT_NEW', was: null, now: null },
            { cadastralId: '99871.1.7', kind: 'REMOVED', was: null, now: null },
        ] });
        mount();
        const items = within(card()!).getAllByRole('listitem').map((li) => li.textContent);
        expect(items[0]).toMatch(/^99871\.1\.1: .*10.*12\.5/);
        expect(items.slice(1)).toEqual([
            `99871.1.2: ${COPY.changeContractGone.replace('{number}', '12/2024')}`,
            `99871.1.2: ${COPY.changeContractNewNoNumber}`,
            `99871.1.7: ${COPY.changeRemoved}`,
        ]);
        // The coming year's 15 August is always ahead; last year's is not.
        expect(card()).toHaveTextContent(`by 15 August ${YEAR}`);
        cleanup();
        withFiled({ ...FILED, changes: null });
        mount();
        expect(card()).toHaveTextContent(COPY.changesUnknown);
    });

    it('takes a mark back, with «Върни», and lets a reader do neither', () => {
        withFiled(FILED);
        const first = mount();
        fireEvent.click(document.getElementById('art70-take-back')!);
        expect(card()).toBeNull();
        expect(screen.queryAllByRole('radio', { checked: true })).toHaveLength(0);
        // Nothing is sent while it can still be undone.
        expect(fetchMock).not.toHaveBeenCalled();
        first.unmount();
        mount(false);
        expect(card()).toHaveTextContent(COPY.changesNone);
        expect(document.getElementById('art70-take-back')).toBeNull();
        expect(markFiled()).toBeNull();
    });
});
