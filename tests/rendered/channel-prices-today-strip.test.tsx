/**
 * «Цени днес» above a price channel's feed (OD51, #2938).
 *
 * What a careless change breaks: a price that differs from the one on
 * «Тенденции» or the dashboard card, an old price that reads as today's, a
 * strip with nothing in it, and prices shown to a farm that may not see them.
 *
 * The three surfaces run on the real SWR, helpers and catalogue; only the HTTP
 * call and the chart drawing are replaced.
 */
import { render, screen, waitFor, within } from '@testing-library/react';
import { SWRConfig } from 'swr';

let mockLocale: 'bg' | 'en' = 'bg';
// The setup file's double speaks English only; these read the real words of both.
jest.mock('next-intl', () => {
    const { readCatalogue } = require('../helpers/catalogue') as typeof import('../helpers/catalogue');
    const books = { bg: readCatalogue('bg'), en: readCatalogue('en') };
    const get = (path: string): unknown =>
        path.split('.').reduce<unknown>((o, k) => (o == null ? undefined : (o as Record<string, unknown>)[k]), books[mockLocale]);
    return {
        useTranslations: (ns: string) => (key: string, values: Record<string, unknown> = {}) =>
            String(get(`${ns}.${key}`) ?? `${ns}.${key}`).replace(/\{(\w+)\}/g, (_m, v: string) => String(values[v] ?? '')),
        useLocale: () => mockLocale,
    };
});
jest.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(search) }));
jest.mock('@/lib/tenant-context-provider', () => ({
    usePermissions: () => ({ admin: { manage: false } }),
    useTenantHref: () => (path: string) => `/t/acme${path}`,
    useTenantApiUrl: () => tenantApiUrl,
}));
jest.mock('@/components/ui/charts', () => ({
    TimeSeriesChart: () => null, Areas: () => null, XAxis: () => null, YAxis: () => null,
}));
jest.mock('@/components/ui/mini-area-chart', () => ({ MiniAreaChart: () => null }));
const apiGet = jest.fn();
jest.mock('@/lib/api-client', () => ({
    ...jest.requireActual('@/lib/api-client'),
    apiGet: (url: string) => apiGet(url),
}));

import { ChannelFeedClient } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient';
import { PricesTodayStrip } from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/PricesTodayStrip';
import { TREND_CHARTABLE } from '@/app-layer/schemas/trends.schemas';
import { MarketTrendsWidget } from '@/components/trends/MarketTrendsWidget';
import { PricesTab } from '@/components/trends/PricesTab';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ApiClientError } from '@/lib/api-client';
import { channelCatalogue } from '../../scripts/channels/seed-channels';
import { readCatalogue } from '../helpers/catalogue';
import { restoreViewport, setViewport } from './viewport';

const bg = readCatalogue('bg');

const tenantApiUrl = (path: string) => `/api/t/acme${path}`;
let search = '';
const NOW = '2026-12-28T09:00:00.000Z';

interface Row { source: string; stage: string | null; price: number; date: string; region?: string; unit?: string }
const series = ({ source, stage, price, date, region = 'BG', unit = 'EUR/t' }: Row) => ({
    source, stage, region, unit, sourceUrl: null, currency: unit.slice(0, 3), label: null,
    lastObservedAt: date,
    // An older price first, as served: quoting it under the newest date is wrong.
    points: [{ date: '2026-10-05', price: 99 }, { date, price }],
});
const zb = (price: number, date: string) => series({ source: 'zarnoborsa', stage: 'EXW', price, date });
const port = (price: number, date: string) => series({ source: 'zarnoborsa', stage: 'FOB', price, date });
const typed = (price: number, date: string) => series({ source: 'platform', stage: null, price, date });
const mzh = (price: number, date: string) => series({ source: 'mzh', stage: 'PURCHASE', price, date });
const ec = (price: number, date: string, region = 'BG') =>
    series({ source: 'ec-agrifood', stage: 'National Average - Not Specified', price, date, region });

let stored: ReturnType<typeof series>[] | Error;
let priceRequests: string[];
let cache = new Map();

beforeEach(() => {
    setViewport('mobile');
    mockLocale = 'bg';
    search = '';
    stored = [];
    priceRequests = [];
    cache = new Map();
    apiGet.mockReset().mockImplementation(async (url: string) => {
        const u = new URL(url, 'http://x');
        if (u.pathname.endsWith('/me/interests')) return { keywords: [] };
        if (!u.pathname.endsWith('/trends/prices')) throw new Error(`unexpected request: ${url}`);
        priceRequests.push(url);
        if (stored instanceof Error) throw stored;
        return {
            commodity: u.searchParams.get('commodity'), range: u.searchParams.get('range'),
            generatedAt: NOW, series: stored,
        };
    });
});

afterEach(restoreViewport);

const app = (children: React.ReactNode, dedupingInterval = 60_000) => (
    <SWRConfig value={{ provider: () => cache, dedupingInterval }}>
        <TooltipProvider>{children}</TooltipProvider>
    </SWRConfig>
);
const strip = (channelKey: string | undefined) => <PricesTodayStrip tenantSlug="acme" channelKey={channelKey} />;
const shown = () => screen.findByRole('region', { name: /^(Цени днес|Последна цена)$/ });
const settled = () => waitFor(() => expect(apiGet).toHaveBeenCalled()).then(() => new Promise((r) => setTimeout(r, 0)));

describe('the price is the one on «Тенденции» and on the dashboard card', () => {
    it.each<[string, ReturnType<typeof series>[], string, string, string]>([
        ['ZarnoBorsa within the week, before a typed price', [typed(150, '2026-12-28'), mzh(188, '2026-12-23'), port(230, '2026-12-22'), zb(201.5, '2026-12-22')], '201,50', '201,50', 'ЗърноБорса'],
        ['ZarnoBorsa gone quiet: the typed price', [zb(201, '2026-11-18'), typed(195, '2026-12-10'), mzh(188, '2026-12-23')], '195', '195', 'Въведена от екипа на Agrent'],
        ['nothing typed: МЗХ, though the EU figure is newer', [zb(201, '2026-11-18'), ec(218.43, '2026-12-24'), mzh(188, '2026-12-16')], '188', '188', 'МЗХ'],
        ['every feed old: the newest of them', [mzh(180, '2026-11-20'), ec(210, '2026-11-02')], '180', '180', 'МЗХ'],
    ])('%s', async (_name, rows, inBulgarian, plain, source) => {
        for (const order of [rows, [...rows].reverse()]) {
            stored = order;
            cache = new Map();
            priceRequests = [];
            const view = render(app(<>
                {strip('crop:wheat')}
                <div data-testid="trends"><PricesTab /></div>
                <div data-testid="card"><MarketTrendsWidget /></div>
            </>));
            const here = await shown();
            expect(within(here).getByText(`${inBulgarian} EUR/t`)).toBeInTheDocument();
            expect(within(here).getByText(source)).toBeInTheDocument();
            const tile = within(screen.getByTestId('trends')).getByText(bg.trends.tiles.latestPrice).parentElement!;
            expect(within(tile).getByText(`${plain} EUR`)).toBeInTheDocument();
            expect(within(screen.getByTestId('card')).getByText(`${plain} EUR`)).toBeInTheDocument();
            // One line of provenance: the source, the stage, the date, the age.
            const line = within(here).getByText(source).parentElement!.textContent;
            expect(within(tile).getByText(source).parentElement!.textContent).toBe(line);
            // One key, so one request and one cached answer for all three.
            expect(new Set(priceRequests)).toEqual(new Set(['/api/t/acme/trends/prices?commodity=wheat&range=3m']));
            expect(priceRequests).toHaveLength(1);
            view.unmount();
        }
    });

    it('diesel: the same line of the bulletin the tile quotes, in its own unit', async () => {
        const diesel = (stage: string, price: number) =>
            series({ source: 'oil-bulletin', stage, price, date: '2026-12-21', unit: 'EUR/1000l' });
        stored = [diesel('with-tax', 1310.25), diesel('without-tax', 670.57)];
        search = 'commodity=diesel';
        render(app(<>{strip('input:diesel')}<PricesTab /></>));
        const here = await shown();
        expect(here).toHaveTextContent(/1\s310,25 EUR\/1000l/);
        expect(here).not.toHaveTextContent('670');
        expect(screen.getByText(/^1\s310,25 EUR$/)).toBeInTheDocument();
    });
});

describe('what the strip says', () => {
    it.each([
        ['2026-12-28', 'Цени днес'],
        ['2026-12-21', 'Цени днес'],
        ['2026-12-20', 'Последна цена'],
        ['2026-11-18', 'Последна цена'],
    ])('a price of %s stands under «%s», with its date', async (date, heading) => {
        // A phone a year behind must not call an old price today's.
        jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2025-12-28T09:00:00Z'));
        stored = [mzh(188, date)];
        render(app(strip('crop:wheat')));
        expect(await screen.findByRole('region', { name: heading })).toHaveTextContent(/2026/);
        jest.restoreAllMocks();
    });

    const urea = () => series({ source: 'world-bank', stage: null, price: 480, date: '2026-11-30', region: 'GLOBAL', unit: 'USD/mt' });
    it.each([
        ['bg', 'Последна цена', '480 USD за тон (световна цена)'],
        ['en', 'Latest price', '480 USD per tonne (world price)'],
    ] as const)('a monthly fertiliser price, in words (%s)', async (locale, heading, words) => {
        mockLocale = locale;
        search = 'commodity=urea';
        stored = [urea()];
        const { container } = render(app(<>{strip('input:urea')}<PricesTab /></>));
        expect(await screen.findByRole('region', { name: heading })).toHaveTextContent(words);
        // The chart of «Тенденции» says the same, its spoken name included.
        expect(screen.getByText(words.slice(4, words.indexOf(' (')))).toBeInTheDocument();
        expect(container.innerHTML).not.toMatch(/GLOBAL|USD\/mt/);
    });

    it.each([
        ['bg', 'with-tax', 'с данъци и акцизи'],
        ['bg', 'without-tax', 'без данъци и акцизи'],
        ['en', 'with-tax', 'including duties and taxes'],
        ['en', 'without-tax', 'excluding duties and taxes'],
    ] as const)('diesel says whether tax is in the price (%s, %s)', async (locale, stage, words) => {
        mockLocale = locale;
        stored = [series({ source: 'oil-bulletin', stage, price: 1310.25, date: '2026-12-21', unit: 'EUR/1000l' })];
        render(app(strip('input:diesel')));
        expect(await screen.findByText(words)).toBeInTheDocument();
        expect(screen.queryByText(new RegExp(stage))).not.toBeInTheDocument();
    });

    it('dates a current price, and says when an old one was last updated', async () => {
        stored = [mzh(188, '2026-12-23')];
        const { unmount } = render(app(strip('crop:wheat')));
        expect(await shown()).toHaveTextContent(/към .*2026/);
        expect(screen.queryByText(/Не е обновявана/)).not.toBeInTheDocument();
        unmount();

        cache = new Map();
        stored = [mzh(188, '2026-11-18')];
        render(app(strip('crop:wheat')));
        expect(await shown()).toHaveTextContent(/188 EUR\/t.*Не е обновявана от .*2026/);
    });

    it('leads to «Тенденции», open on the same commodity', async () => {
        stored = [mzh(188, '2026-12-23')];
        render(app(strip('crop:barley')));
        expect(within(await shown()).getByRole('link', { name: 'Тенденции' }))
            .toHaveAttribute('href', '/t/acme/trends?commodity=barley');
    });

    it('never shows the last channel\'s price while the next one loads', async () => {
        stored = [mzh(188, '2026-12-23')];
        const { rerender, container } = render(app(strip('crop:wheat')));
        await shown();
        stored = [mzh(171, '2026-12-23')];
        rerender(app(strip('crop:barley')));
        expect(container).toBeEmptyDOMElement();
        expect(await shown()).toHaveTextContent('171 EUR/t');
    });

    it('takes the EU\'s average over its delivery points, as the tile does', async () => {
        const at = (stage: string, price: number) => series({ source: 'ec-agrifood', stage, price, date: '2026-12-21', region: 'EU' });
        stored = [at('FGATE', 205), at('National Average - Not Specified', 214)];
        render(app(<>{strip('crop:wheat')}<PricesTab /></>));
        expect(await shown()).toHaveTextContent('214 EUR/t (ЕС)');
        expect(screen.getByText('214 EUR')).toBeInTheDocument();
    });

    it('names the region of a figure that is not Bulgarian', async () => {
        stored = [ec(214, '2026-12-21', 'EU')];
        render(app(strip('crop:wheat')));
        expect(await shown()).toHaveTextContent('214 EUR/t (ЕС)');
    });

    it('is in English for an English reader', async () => {
        mockLocale = 'en';
        stored = [mzh(188.5, '2026-12-23')];
        render(app(strip('crop:wheat')));
        const here = await screen.findByRole('region', { name: 'Prices today' });
        expect(here).toHaveTextContent('188.50 EUR/t');
        expect(within(here).getByRole('link', { name: 'Trends' })).toBeInTheDocument();
    });
});

describe('no strip rather than an empty one', () => {
    it.each<[string, ReturnType<typeof series>[] | Error]>([
        ['no series at all', []],
        ['a series with no price in it', [{ ...mzh(1, '2026-12-23'), points: [] }]],
        ['a farm restricted for a failed payment', new ApiClientError('no', 'PAST_DUE_RESTRICTED', 403)],
        ['the server failed', new ApiClientError('no', 'INTERNAL', 500)],
    ])('%s', async (_name, answer) => {
        stored = answer;
        const { container } = render(app(strip('crop:wheat')));
        await settled();
        expect(priceRequests).toHaveLength(1);
        expect(container).toBeEmptyDOMElement();
    });

    it('takes a price off the screen once the farm is refused, and keeps it through a lost connection', async () => {
        stored = [mzh(188, '2026-12-23')];
        const first = render(app(strip('crop:wheat'), 0));
        await shown();
        first.unmount();

        stored = new TypeError('Failed to fetch');
        const second = render(app(strip('crop:wheat'), 0));
        await waitFor(() => expect(priceRequests).toHaveLength(2));
        await settled();
        expect(screen.getByText('188 EUR/t')).toBeInTheDocument();
        second.unmount();

        stored = new ApiClientError('no', 'PAST_DUE_RESTRICTED', 403);
        const third = render(app(strip('crop:wheat'), 0));
        await waitFor(() => expect(screen.queryByText('188 EUR/t')).not.toBeInTheDocument());
        third.unmount();

        // The refusal stands when the next request fails for another reason.
        stored = new TypeError('Failed to fetch');
        const { container } = render(app(strip('crop:wheat'), 0));
        await waitFor(() => expect(priceRequests).toHaveLength(4));
        await settled();
        expect(container).toBeEmptyDOMElement();
    });

    it('asks for a price in exactly the nine channels that can have one', async () => {
        stored = [];
        const keys = channelCatalogue().map((c) => c.key);
        render(app(<>{[undefined, ...keys].map((k) => <PricesTodayStrip key={k ?? '-'} tenantSlug="acme" channelKey={k} />)}</>));
        await settled();
        expect(keys).toHaveLength(49);
        expect(priceRequests.map((u) => new URL(u, 'http://x').searchParams.get('commodity')).sort())
            .toEqual([...TREND_CHARTABLE].sort());
        expect(priceRequests).toHaveLength(9);
    });
});

describe.each(['mobile', 'desktop'] as const)('in the channel itself, on %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    const open = (key: string) => {
        const prices = apiGet.getMockImplementation()!;
        apiGet.mockImplementation(async (url: string) => {
            if (url === '/api/social/channels?tenantSlug=acme') {
                return { channels: [{ id: 'c1', key, nameBg: 'Канал', nameEn: 'Channel', joined: false, banned: false, slowModeSeconds: 0, muted: null, unreadCount: null }] };
            }
            if (url === '/api/social/channels/c1') return { posts: [], hasMore: false };
            return prices(url);
        });
        render(app(<ChannelFeedClient tenantSlug="acme" channelId="c1" myUserId="u1" />));
    };

    it('stands above the feed of a price channel, for a reader who has not joined', async () => {
        stored = [mzh(188, '2026-12-23')];
        open('crop:wheat');
        const here = await shown();
        const feed = await screen.findByText(bg.channels.feedEmpty);
        expect(here.compareDocumentPosition(feed) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('is absent from a region\'s channel, which asks for no price', async () => {
        stored = [mzh(188, '2026-12-23')];
        open('oblast:BG-16');
        await screen.findByRole('heading', { level: 1, name: 'Канал' });
        await screen.findByText(bg.channels.feedEmpty);
        expect(screen.queryByText(/^(Цени днес|Последна цена)$/)).not.toBeInTheDocument();
        expect(priceRequests).toEqual([]);
    });
});
