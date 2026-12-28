/**
 * What crops are offered for on the exchange, on «Табло» (owner, 2026-12-28).
 *
 * What a careless change breaks: an empty box on the home page, a tap that
 * opens the whole exchange, and prices left on the screen of a farm refused them.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

let mockLocale: 'bg' | 'en' = 'bg';
jest.mock('next-intl', () => {
    const { readCatalogue } = require('../helpers/catalogue') as typeof import('../helpers/catalogue');
    const books = { bg: readCatalogue('bg'), en: readCatalogue('en') };
    const get = (path: string): unknown =>
        path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], books[mockLocale]);
    return {
        useTranslations: (ns: string) => (key: string, values: Record<string, unknown> = {}) =>
            String(get(`${ns}.${key}`) ?? `${ns}.${key}`).replace(/\{(\w+)\}/g, (_m, v: string) => String(values[v] ?? '')),
        useLocale: () => mockLocale,
    };
});
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantHref: () => (path: string) => `/t/acme${path}`,
    useTenantApiUrl: () => tenantApiUrl,
}));
const tenantApiUrl = (path: string) => `/api/t/acme${path}`;
const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (url: string) => apiGet(url),
}));

import ListingPricesStrip from '@/app/t/[tenantSlug]/(app)/dashboard/ListingPricesStrip';
import { ApiClientError } from '@/lib/api-client';

let cache = new Map();
beforeEach(() => {
    mockLocale = 'bg';
    cache = new Map();
    apiGet.mockReset();
});
/** A new map each time, so the hook asks again instead of waiting out its 5 s window. */
const show = () => {
    cache = new Map(cache);
    return render(<SWRConfig value={{ provider: () => cache }}><ListingPricesStrip /></SWRConfig>);
};
const settled = (calls = 1) =>
    waitFor(() => expect(apiGet).toHaveBeenCalledTimes(calls)).then(() => new Promise((r) => setTimeout(r, 0)));
const offers = {
    prices: [
        { commodity: 'wheat', pricePerTonne: '188.5', priceCurrency: 'EUR' },
        { commodity: 'rapeseed', pricePerTonne: '1420', priceCurrency: 'EUR' },
    ],
};

it.each([
    ['bg', 'Най-ниски цени в Борсата', 'Пшеница', 'от 188,50 EUR/t'],
    ['en', 'Lowest prices on the Exchange', 'Wheat', 'from 188.50 EUR/t'],
] as const)('each crop with its price opens its own offers (%s)', async (locale, title, crop, price) => {
    mockLocale = locale;
    apiGet.mockResolvedValue(offers);
    show();
    const strip = await screen.findByRole('region', { name: title });
    expect(apiGet).toHaveBeenCalledWith('/api/t/acme/exchange/lowest-prices');
    const links = within(strip).getAllByRole('link');
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
        '/t/acme/exchange?side=SELL&kind=CULTURE&commodity=wheat',
        '/t/acme/exchange?side=SELL&kind=CULTURE&commodity=rapeseed',
    ]);
    expect(links[0]).toHaveTextContent(`${crop}${price}`);
});

it.each<[string, unknown]>([
    ['no crop is on offer', { prices: [] }],
    ['the exchange is off for the farm', new ApiClientError('no', 'FORBIDDEN', 403)],
    ['the server failed', new ApiClientError('no', 'INTERNAL', 500)],
])('nothing at all when %s', async (_name, answer) => {
    if (answer instanceof Error) apiGet.mockRejectedValue(answer);
    else apiGet.mockResolvedValue(answer);
    const { container } = show();
    await settled();
    expect(container).toBeEmptyDOMElement();
});

it('a farm refused later loses the prices it had, and they do not come back', async () => {
    apiGet.mockResolvedValue(offers);
    const first = show();
    await screen.findByRole('region');
    first.unmount();

    apiGet.mockRejectedValue(new ApiClientError('no', 'PAST_DUE_RESTRICTED', 403));
    const second = show();
    await waitFor(() => expect(screen.queryByRole('region')).not.toBeInTheDocument());
    second.unmount();

    apiGet.mockRejectedValue(new TypeError('Failed to fetch'));
    const { container } = show();
    await settled(3);
    expect(container).toBeEmptyDOMElement();
});
