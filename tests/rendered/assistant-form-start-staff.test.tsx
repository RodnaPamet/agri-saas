/**
 * What Agrent's own staff write opens filled from what the assistant prepared
 * (#3891): events, promotions, suppliers and the prices of a day.
 *
 * All of it reaches every farm, so what is held first is that opening sends
 * nothing, and that a correction keeps what was not said.
 */
import * as React from 'react';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import { toast } from 'sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { writeFormStart } from '@/lib/assistant/form-start';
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
    const context = {
        tenantName: 'Acme Farms',
        tenantSlug: 'acme',
        currencySymbol: '€',
        permissions: { canWrite: true, canAdmin: true },
        availableModules: [],
        isPlatformTenant: true,
    };
    return {
        useTenantApiUrl: () => apiUrl,
        useTenantHref: () => href,
        useTenantContext: () => context,
        usePermissions: () => ({ reports: { export: false } }),
    };
});

import { AgriEventsConsoleClient } from '@/app/t/[tenantSlug]/(app)/admin/agri-events/AgriEventsConsoleClient';
import { CompaniesAdminClient } from '@/app/t/[tenantSlug]/(app)/admin/companies/CompaniesAdminClient';
import { PriceOverridesClient } from '@/app/t/[tenantSlug]/(app)/admin/market-prices/PriceOverridesClient';
import { PromotionsAdminClient } from '@/app/t/[tenantSlug]/(app)/admin/promotions/PromotionsAdminClient';

const EN = readCatalogue('en');
const NOTICE = 'filled-by-assistant';

const ONE_DAY = {
    id: 'event-1',
    title: 'Ден на полето',
    description: null,
    category: 'training',
    // 10:00 to 16:00 in Bulgaria, in winter.
    startsAt: '2027-02-10T08:00:00.000Z',
    endsAt: '2027-02-10T14:00:00.000Z',
    place: 'Добрич',
    url: null,
};
const LONG_AGO = { ...ONE_DAY, id: 'event-2', title: 'Стар панаир', category: 'fair', startsAt: '2025-02-10T08:00:00.000Z', endsAt: '2025-02-12T14:00:00.000Z' };
const PROMOTION = {
    id: 'promo-1',
    companyId: 'company-1',
    companyName: 'Семена Тест ООД',
    title: 'Пролетни семена',
    body: 'Отстъпка',
    mediaUrl: null,
    category: 'seeds',
    ctaUrl: null,
    pppRegistrationNo: '01-ПРЗ',
    sourceFileId: 'file-1',
    publishedAt: null,
    validFrom: '2027-02-01',
    validTo: '2027-03-31',
    status: 'DRAFT',
    leadCount: 0,
};
const COMPANY = {
    id: 'company-1',
    name: 'Семена Тест ООД',
    eik: '000000001',
    websiteUrl: null,
    contactName: 'Елена Тестова',
    contactEmail: 'elena@example.com',
    contactPhone: null,
    notes: null,
    promotionCount: 1,
};
const PRICE = (commodity: string, entryUnit: string) =>
    ({ commodity, entryUnit, entryCurrency: 'EUR', typed: null, api: null, apiFeed: 'none' });

let answers: Record<string, unknown> = {};
const originalFetch = global.fetch;

const writes = () =>
    (global.fetch as jest.Mock).mock.calls
        .map(([url, init]) => ({
            request: `${(init as RequestInit | undefined)?.method ?? 'GET'} ${String(url)}`,
            body: (init as RequestInit | undefined)?.body,
        }))
        .filter(({ request }) => !request.startsWith('GET'));
const sent = () => JSON.parse(String(writes()[0].body)) as Record<string, unknown>;

function open(path: string, page: React.ReactElement, draft: Record<string, unknown>) {
    window.history.replaceState({}, '', `/t/acme${path}`);
    expect(writeFormStart('acme', { web: path, ...draft })).toBe(`/t/acme${path}`);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    return render(
        <QueryClientProvider client={client}>
            <TooltipProvider>{page}</TooltipProvider>
        </QueryClientProvider>,
    );
}
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const save = (id: string) => userEvent.setup().click(field(id));

beforeEach(() => {
    setViewport('desktop');
    window.sessionStorage.clear();
    answers = {
        '/admin/agri-events': { upcoming: [ONE_DAY], past: [LONG_AGO] },
        '/admin/promotions': { promotions: [PROMOTION] },
        '/admin/companies': { companies: [COMPANY] },
        '/admin/market-prices/overrides': {
            commodities: [PRICE('wheat', 'EUR/t'), PRICE('ammonium-nitrate', 'EUR/t'), PRICE('diesel', 'EUR/l')],
        },
    };
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        const path = String(url).split('?')[0].replace('/api/t/acme', '');
        return { ok: true, status: 200, json: async () => answers[path] ?? {} };
    }) as unknown as typeof fetch;
});
afterEach(() => {
    global.fetch = originalFetch;
    restoreViewport();
    jest.restoreAllMocks();
    window.history.replaceState({}, '', '/');
});

describe('an event', () => {
    const page = <AgriEventsConsoleClient tenantSlug="acme" />;

    it('opens new, and is sent in Bulgarian time only when saved', async () => {
        open('/admin/agri-events', page, {
            form: 'agri_event', title: 'Агра', category: 'fair', startDate: '2027-02-24', startTime: '09:30',
            endDate: '2027-02-28', place: 'Пловдив', url: 'https://example.com/agra',
        });
        expect(await screen.findByTestId(NOTICE)).toHaveTextContent(EN.common.filledByAssistant);
        expect(field('agri-event-title-input')).toHaveValue('Агра');
        expect(field('agri-event-start-time-input')).toHaveValue('09:30');
        expect(writes()).toEqual([]);

        await save('agri-event-save-btn');
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0].request).toBe('POST /api/t/acme/admin/agri-events');
        expect(sent()).toMatchObject({
            title: 'Агра', category: 'fair', place: 'Пловдив', url: 'https://example.com/agra',
            startsAt: '2027-02-24T07:30:00.000Z', endsAt: '2027-02-28T15:00:00.000Z',
        });
    });

    it('a one-day event that moves takes its end along, and keeps the rest', async () => {
        open('/admin/agri-events', page, {
            form: 'agri_event', record: { id: 'event-1', label: 'Ден на полето' }, startDate: '2027-02-17',
        });
        await screen.findByTestId(NOTICE);
        expect(field('agri-event-title-input')).toHaveValue('Ден на полето');
        await save('agri-event-save-btn');
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0].request).toBe('PATCH /api/t/acme/admin/agri-events/event-1');
        expect(sent()).toMatchObject({
            category: 'training', place: 'Добрич',
            startsAt: '2027-02-17T08:00:00.000Z', endsAt: '2027-02-17T14:00:00.000Z',
        });
    });

    it('a past one is found too, though its tab is not open', async () => {
        open('/admin/agri-events', page, {
            form: 'agri_event', record: { id: 'event-2', label: 'Стар панаир' }, place: 'Русе',
        });
        await screen.findByTestId(NOTICE);
        expect(field('agri-event-title-input')).toHaveValue('Стар панаир');
        expect(field('agri-event-place-input')).toHaveValue('Русе');
    });

    it('one that is gone says so, and opens nothing', async () => {
        const refused = jest.spyOn(toast, 'error').mockReturnValue('toast');
        open('/admin/agri-events', page, {
            form: 'agri_event', record: { id: 'event-9', label: 'Няма го' }, place: 'Русе',
        });
        // The read is tried twice, a second apart, before the person is told.
        await waitFor(() => expect(refused).toHaveBeenCalled(), { timeout: 4000 });
        expect(refused.mock.calls[0][0]).toBe(EN.common.startRecordMissing);
        expect(screen.queryByTestId(NOTICE)).toBeNull();
    });

    it('is empty again when the person opens the form themselves', async () => {
        open('/admin/agri-events', page, { form: 'agri_event', title: 'Агра', startDate: '2027-02-24' });
        await screen.findByTestId(NOTICE);
        await save('agri-event-cancel-btn');
        await waitFor(() => expect(screen.queryByTestId(NOTICE)).toBeNull());
        await save('new-agri-event-btn');
        await waitFor(() => expect(field('agri-event-title-input')).toHaveValue(''));
        expect(screen.queryByTestId(NOTICE)).toBeNull();
    });
});

describe('a promotion', () => {
    const page = <PromotionsAdminClient tenantSlug="acme" />;

    it('opens new, with the supplier on file chosen and no permit number', async () => {
        open('/admin/promotions', page, {
            form: 'promotion', companyName: 'семена тест ООД', title: 'Есен', category: 'products', validTo: '2027-10-31',
        });
        await screen.findByTestId(NOTICE);
        expect(field('promo-title')).toHaveValue('Есен');
        expect(field('promo-ppp-no')).toHaveValue('');
        expect(writes()).toEqual([]);

        await save('save-promotion-btn');
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0].request).toBe('POST /api/t/acme/admin/promotions');
        expect(sent()).toMatchObject({
            companyId: 'company-1', title: 'Есен', category: 'products', validFrom: null, validTo: '2027-10-31',
            pppRegistrationNo: null,
        });
        expect(sent()).not.toHaveProperty('companyName');
    });

    it('a supplier nobody has written down stays a new name', async () => {
        open('/admin/promotions', page, { form: 'promotion', companyName: 'Нова Тест ЕООД', title: 'Есен' });
        await screen.findByTestId(NOTICE);
        await save('save-promotion-btn');
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(sent()).toMatchObject({ companyName: 'Нова Тест ЕООД', category: 'service' });
        expect(sent()).not.toHaveProperty('companyId');
    });

    it('a correction keeps the permit number, the leaflet and the days', async () => {
        open('/admin/promotions', page, {
            form: 'promotion', record: { id: 'promo-1', label: 'пролетни' }, title: 'Пролет 2027',
        });
        await screen.findByTestId(NOTICE);
        await save('save-promotion-btn');
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0].request).toBe('PATCH /api/t/acme/admin/promotions/promo-1');
        expect(sent()).toMatchObject({
            companyId: 'company-1', title: 'Пролет 2027', body: 'Отстъпка', category: 'seeds',
            pppRegistrationNo: '01-ПРЗ', sourceFileId: 'file-1', validFrom: '2027-02-01', validTo: '2027-03-31',
        });
    });
});

describe('a supplier', () => {
    it('changes only what was said', async () => {
        open('/admin/companies', <CompaniesAdminClient tenantSlug="acme" />, {
            form: 'company', record: { id: 'company-1', label: 'Семена' }, contactPhone: '0888 000 000',
        });
        await screen.findByTestId(NOTICE);
        expect(field('company-contact-name')).toHaveValue('Елена Тестова');
        expect(writes()).toEqual([]);
        await save('save-company-btn');
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(writes()[0].request).toBe('PATCH /api/t/acme/admin/companies/company-1');
        expect(sent()).toMatchObject({ name: 'Семена Тест ООД', contactEmail: 'elena@example.com', contactPhone: '0888 000 000' });
    });
});

describe('the prices of a day', () => {
    it('only the said ones are filled, and saving still asks first', async () => {
        const user = userEvent.setup();
        open('/admin/market-prices', <PriceOverridesClient />, {
            form: 'day_prices', priceDay: '2026-12-24', wheat: 190.5, 'ammonium-nitrate': 340,
        });
        await screen.findByTestId(NOTICE);
        await waitFor(() => expect(field('price-wheat')).toHaveValue('190.5'));
        expect(field('price-ammonium-nitrate')).toHaveValue('340');
        expect(field('price-diesel')).toHaveValue('');

        await user.click(screen.getByRole('button', { name: EN.admin.marketPrices.saveDay }));
        const asked = await screen.findByRole('dialog');
        expect(writes()).toEqual([]);
        await user.click(within(asked).getByRole('button', { name: EN.admin.marketPrices.saveDay }));
        await waitFor(() => expect(writes()).toHaveLength(1));
        expect(sent()).toMatchObject({
            date: '2026-12-24',
            prices: [{ commodity: 'wheat', value: 190.5 }, { commodity: 'ammonium-nitrate', value: 340 }],
        });
        await waitFor(() => expect(screen.queryByTestId(NOTICE)).toBeNull());
    });
});
