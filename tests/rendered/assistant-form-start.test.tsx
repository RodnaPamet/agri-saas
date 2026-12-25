/**
 * The forms of the farm's pages open filled from what the assistant prepared
 * (#3891), and nothing is saved by it.
 *
 * What the person sees decides whether this is safe: the values are the ones
 * they said, a line says where they came from, a correction changes only the
 * fields named, and a start is used once, on the page it was written for.
 */
import * as React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast } from 'sonner';

import { TooltipProvider } from '@/components/ui/tooltip';
import {
    FORM_START_KEY,
    FORM_START_LASTS_MS,
    takeFormStart,
    writeFormStart,
} from '@/lib/assistant/form-start';
import { readCatalogue } from '../helpers/catalogue';
import { restoreViewport, setViewport } from './viewport';

const mockRouter = {
    push: jest.fn(),
    replace: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    refresh: jest.fn(),
    prefetch: jest.fn(),
};
jest.mock('next/navigation', () => ({
    useRouter: () => mockRouter,
    usePathname: () => window.location.pathname,
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));

jest.mock('@/lib/tenant-context-provider', () => {
    const apiUrl = (p: string) => `/api/t/acme${p}`;
    const href = (p: string) => `/t/acme${p}`;
    const context = { tenantName: 'Acme Farms', tenantSlug: 'acme', currencySymbol: '€' };
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => href,
        useTenantContext: () => context,
        usePermissions: () => ({ reports: { export: false } }),
    };
});

import { BinsClient } from '@/app/t/[tenantSlug]/(app)/grain/bins/BinsClient';
import { SeasonsClient } from '@/app/t/[tenantSlug]/(app)/planning/seasons/SeasonsClient';
import { CropPlansClient } from '@/app/t/[tenantSlug]/(app)/planning/CropPlansClient';
import { MaintenanceTab } from '@/app/t/[tenantSlug]/(app)/assets/[id]/MaintenanceTab';

const COMMON = readCatalogue('en').common;
const NOTICE = 'filled-by-assistant';

const SEASON = {
    id: 'season-1',
    name: 'Стопанска 2026',
    status: 'ACTIVE',
    startDate: '2026-10-01T00:00:00.000Z',
    endDate: '2027-09-30T00:00:00.000Z',
};

/** What each address answers; anything else is an empty list. */
let answers: Record<string, unknown> = {};
const originalFetch = global.fetch;
const requests = () =>
    (global.fetch as jest.Mock).mock.calls.map(([url, init]) => ({
        url: String(url),
        method: (init as RequestInit | undefined)?.method ?? 'GET',
    }));

function onPage(path: string) {
    window.history.replaceState({}, '', `/t/acme${path}`);
}

function mount(page: React.ReactElement) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return render(
        <QueryClientProvider client={client}>
            <TooltipProvider>{page}</TooltipProvider>
        </QueryClientProvider>,
    );
}

const field = (id: string) => {
    const found = document.getElementById(id);
    if (!(found instanceof HTMLInputElement || found instanceof HTMLTextAreaElement)) {
        throw new Error(`No field #${id} on the page`);
    }
    return found;
};

const bins = (canWrite = true) => (
    <BinsClient fetchedAt={1767225600000} initialBins={[]} tenantSlug="acme" permissions={{ canWrite }} />
);
const seasons = () => (
    <SeasonsClient initialSeasons={[SEASON]} tenantSlug="acme" permissions={{ canWrite: true }} />
);

beforeEach(() => {
    setViewport('desktop');
    window.sessionStorage.clear();
    answers = {};
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        const path = String(url).split('?')[0].replace('/api/t/acme', '');
        return { ok: true, status: 200, json: async () => answers[path] ?? [] };
    }) as unknown as typeof fetch;
});

afterEach(() => {
    global.fetch = originalFetch;
    restoreViewport();
    jest.restoreAllMocks();
    onPage('');
});

describe('the start itself', () => {
    const draft = { form: 'bin', web: '/grain/bins', name: 'Силоз 4', kind: 'BIN', capacityTonnes: 300 };

    it('is taken once, on the page it was written for', () => {
        expect(writeFormStart('acme', draft)).toBe('/t/acme/grain/bins');

        onPage('/grain/contracts');
        expect(takeFormStart('bin')).toBeNull();
        onPage('/grain/bins');
        expect(takeFormStart('contract')).toBeNull();

        expect(takeFormStart('bin')?.values).toMatchObject({ name: 'Силоз 4', capacityTonnes: 300 });
        expect(takeFormStart('bin')).toBeNull();
    });

    it('is forgotten when it is old, and when it cannot be read', () => {
        onPage('/grain/bins');
        const now = Date.now();
        writeFormStart('acme', draft);
        const clock = jest.spyOn(Date, 'now').mockReturnValue(now + FORM_START_LASTS_MS + 60_000);
        expect(takeFormStart('bin')).toBeNull();
        clock.mockRestore();
        expect(window.sessionStorage.getItem(FORM_START_KEY)).toBeNull();

        window.sessionStorage.setItem(FORM_START_KEY, 'not json');
        expect(takeFormStart('bin')).toBeNull();
    });

    it('is not written for a form the pages do not have', () => {
        expect(writeFormStart('acme', { form: 'payroll', web: '/grain/payroll' })).toBeNull();
        expect(window.sessionStorage.getItem(FORM_START_KEY)).toBeNull();
    });
});

describe.each(['desktop', 'mobile'] as const)('a new record (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('opens filled, says who filled it, and saves nothing', async () => {
        onPage('/grain/bins');
        writeFormStart('acme', { form: 'bin', web: '/grain/bins', name: 'Силоз 4', capacityTonnes: 300 });
        mount(bins());

        expect(await screen.findByTestId(NOTICE)).toHaveTextContent(COMMON.filledByAssistant);
        expect(field('bin-name-input')).toHaveValue('Силоз 4');
        expect(Number(field('bin-capacity-input').value)).toBe(300);
        expect(requests().filter((request) => request.method !== 'GET')).toEqual([]);
    });

    it('is empty again when the person closes it and opens it themselves', async () => {
        const user = userEvent.setup();
        onPage('/planning/seasons');
        writeFormStart('acme', {
            form: 'season',
            web: '/planning/seasons',
            name: 'Стопанска 2027',
            startDate: '2027-10-01',
        });
        mount(seasons());
        await screen.findByTestId(NOTICE);
        expect(field('season-name')).toHaveValue('Стопанска 2027');

        await user.click(document.getElementById('season-cancel') as HTMLElement);
        await waitFor(() => expect(document.getElementById('season-form')).toBeNull());

        await user.click(document.getElementById('new-season-btn') as HTMLElement);
        await waitFor(() => expect(field('season-name')).toHaveValue(''));
        expect(screen.queryByTestId(NOTICE)).toBeNull();
    });
});

it('opens on a page that is already showing', async () => {
    onPage('/grain/bins');
    mount(bins());
    expect(screen.queryByTestId(NOTICE)).toBeNull();

    act(() => {
        writeFormStart('acme', { form: 'bin', web: '/grain/bins', name: 'Склад 2' });
    });

    expect(await screen.findByTestId(NOTICE)).toBeInTheDocument();
    expect(field('bin-name-input')).toHaveValue('Склад 2');
});

it('opens nothing for someone who may not write', async () => {
    onPage('/grain/bins');
    writeFormStart('acme', { form: 'bin', web: '/grain/bins', name: 'Силоз 4' });
    mount(bins(false));
    await act(async () => undefined);
    expect(document.getElementById('bin-name-input')).toBeNull();
});

describe('a correction', () => {
    const correction = (id: string) => ({
        form: 'season',
        web: '/planning/seasons',
        record: { id, label: 'Стопанска 2026' },
        name: 'Стопанска 2026/27',
    });

    it('changes what was said and keeps the rest of the record', async () => {
        const user = userEvent.setup();
        answers['/planning/seasons'] = [SEASON];
        onPage('/planning/seasons');
        writeFormStart('acme', correction('season-1'));
        mount(seasons());

        await screen.findByTestId(NOTICE);
        expect(field('season-name')).toHaveValue('Стопанска 2026/27');

        await user.click(document.getElementById('season-submit') as HTMLElement);
        await waitFor(() => expect(requests().some((request) => request.method === 'PATCH')).toBe(true));
        const [url, init] = (global.fetch as jest.Mock).mock.calls.find(
            ([, options]) => (options as RequestInit | undefined)?.method === 'PATCH',
        ) as [string, RequestInit];
        expect(url).toBe('/api/t/acme/planning/seasons/season-1');
        const body = JSON.parse(String(init.body)) as Record<string, string>;
        expect(body.name).toBe('Стопанска 2026/27');
        expect(body.startDate).toContain('2026-10-01');
        expect(body.endDate).toContain('2027-09-30');
    });

    it('says so when the record is gone, and opens no empty form', async () => {
        const refused = jest.spyOn(toast, 'error').mockReturnValue('toast');
        answers['/planning/seasons'] = [SEASON];
        onPage('/planning/seasons');
        writeFormStart('acme', correction('season-gone'));
        mount(seasons());

        // The read is tried twice, a second apart, before the person is told.
        await waitFor(() => expect(refused).toHaveBeenCalled(), { timeout: 4000 });
        expect(refused.mock.calls[0][0]).toBe(COMMON.startRecordMissing);
        expect(document.getElementById('season-form')).toBeNull();
    });
});

it('keeps the field of a crop plan together with its block', async () => {
    answers['/locations/block-1/parcels'] = { parcels: [{ id: 'parcel-7', name: 'Нива 7' }] };
    onPage('/planning');
    writeFormStart('acme', {
        form: 'crop_plan',
        web: '/planning',
        name: 'Маруля пролет',
        chosenCrop: { id: 'ct-1', label: 'Маруля' },
        chosenSeason: { id: 'season-1', label: 'Стопанска 2026' },
        chosenBlock: { id: 'block-1', label: 'Долен блок' },
        chosenParcel: { id: 'parcel-7', label: 'Нива 7' },
        successions: 4,
        intervalDays: 14,
    });
    mount(
        <CropPlansClient
            initialPlans={[]}
            seasons={[{ id: 'season-1', name: 'Стопанска 2026' }]}
            cropTypes={[{ id: 'ct-1', name: 'Маруля' }]}
            varieties={[]}
            locations={[{ id: 'block-1', name: 'Долен блок' }]}
            tenantSlug="acme"
            permissions={{ canWrite: true }}
        />,
    );

    await screen.findByTestId(NOTICE);
    expect(field('crop-plan-name')).toHaveValue('Маруля пролет');
    expect(Number(field('crop-plan-successions').value)).toBe(4);
    expect(Number(field('crop-plan-interval').value)).toBe(14);
    const form = document.getElementById('crop-plan-form') as HTMLElement;
    await waitFor(() => expect(form).toHaveTextContent('Нива 7'));
    for (const chosen of ['Маруля', 'Стопанска 2026', 'Долен блок']) {
        expect(form).toHaveTextContent(chosen);
    }
});

it('records a service on the day it was done, not the day it is typed', async () => {
    const user = userEvent.setup();
    const done = jest.fn();
    mount(
        <MaintenanceTab
            assetId="tractor-1"
            canWrite
            assetStatus="ACTIVE"
            onStatusChange={jest.fn()}
            starting={{ kind: 'REPAIR', doneOn: '2026-12-01', description: 'Смяна на ремък', cost: 180 }}
            onStartDone={done}
        />,
    );

    await screen.findByTestId(NOTICE);
    expect(field('maint-desc')).toHaveValue('Смяна на ремък');
    expect(Number(field('maint-cost').value)).toBe(180);

    const save = readCatalogue('en').assets.maintAdd;
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: save }));
    await waitFor(() => expect(requests().some((request) => request.method === 'POST')).toBe(true));
    const [, init] = (global.fetch as jest.Mock).mock.calls.find(
        ([, options]) => (options as RequestInit | undefined)?.method === 'POST',
    ) as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({
        kind: 'REPAIR',
        openedAt: expect.stringContaining('2026-12-01') as unknown,
        description: 'Смяна на ремък',
    });
    await waitFor(() => expect(done).toHaveBeenCalled());
});
