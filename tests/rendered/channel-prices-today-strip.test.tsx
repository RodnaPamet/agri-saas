/**
 * «Цени днес» — the strip above a channel feed.
 *
 * The server decides which price leads, what is stale and what "today" is;
 * this pins that the CLIENT says each answer honestly: a stale price is SHOWN
 * with its date and the «не е актуална» mark (owner ruling 2026-12-22), a
 * fresh one carries no mark, «Всички цени» leads to «Тенденции», only the nine
 * chartable channels ask at all, and a failed or pending read is silent.
 *
 * Both viewports: the strip has no media-query branch today, and asserting it
 * on a desktop as well keeps a future one from going unexecuted under jsdom's
 * phone default.
 */
import { render, screen } from '@testing-library/react';

import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () => ({
    useTranslations: (ns?: string) => (key: string, vars?: Record<string, string>) =>
        `${ns}.${key}${vars ? `(${Object.values(vars).join(',')})` : ''}`,
}));

jest.mock('@/lib/api-client', () => ({ apiGet: jest.fn() }));
const tenantSwr = jest.fn();
jest.mock('swr', () => ({ __esModule: true, default: (...a: unknown[]) => tenantSwr(...a) }));

import {
    PricesTodayStrip,
    channelPriceCommodity,
} from '@/app/t/[tenantSlug]/(app)/channels/[channelId]/PricesTodayStrip';

const P = 'channels.pricesToday';

function row(over: Record<string, unknown>) {
    return {
        source: 'mzh',
        sourceUrl: null,
        label: null,
        region: 'BG',
        unit: 't',
        currency: 'EUR',
        price: 188,
        observedOn: '2026-12-16',
        stale: false,
        ...over,
    };
}

function answer(prices: unknown[]) {
    tenantSwr.mockImplementation(() => ({
        data: { commodity: 'wheat', day: '2026-12-22', prices },
    }));
}

beforeEach(() => tenantSwr.mockReset());
afterEach(restoreViewport);

for (const viewport of ['mobile', 'desktop'] as const) {
    it(`${viewport}: a fresh price with its source and date, and no mark`, () => {
        setViewport(viewport);
        answer([row({})]);
        render(<PricesTodayStrip tenantSlug="farm" channelKey="crop:wheat" />);
        expect(tenantSwr.mock.calls[0][0]).toBe('/api/t/farm/trends/today?commodity=wheat');
        expect(screen.getByRole('region', { name: `${P}.title` })).toBeInTheDocument();
        expect(screen.getByText('188 EUR/t')).toBeInTheDocument();
        expect(screen.getByText('trends.sources.mzh')).toBeInTheDocument();
        expect(screen.getByText(new RegExp(`^${P}.asOf\\(`))).toBeInTheDocument();
        expect(screen.queryByText(`${P}.notCurrent`)).toBeNull();
    });

    it(`${viewport}: a STALE price is still shown, dated and marked not current`, () => {
        setViewport(viewport);
        answer([row({ source: 'zarnoborsa', price: 190.5, observedOn: '2026-12-01', stale: true })]);
        render(<PricesTodayStrip tenantSlug="farm" channelKey="crop:wheat" />);
        expect(screen.getByText('190.5 EUR/t')).toBeInTheDocument();
        expect(screen.getByText(`${P}.notCurrent`)).toBeInTheDocument();
        expect(screen.getByText('trends.sources.zarnoborsa')).toBeInTheDocument();
    });
}

it('«Всички цени» links to «Тенденции»', () => {
    answer([row({})]);
    render(<PricesTodayStrip tenantSlug="farm" channelKey="crop:wheat" />);
    expect(screen.getByRole('link', { name: `${P}.allPrices` })).toHaveAttribute(
        'href',
        '/t/farm/trends',
    );
});

it("diesel's two lines each carry their own label", () => {
    answer([
        row({ source: 'oil-bulletin', label: 'с акцизи', unit: '1000 l', price: 1310 }),
        row({ source: 'oil-bulletin', label: 'без акцизи', unit: '1000 l', price: 700 }),
    ]);
    render(<PricesTodayStrip tenantSlug="farm" channelKey="input:diesel" />);
    expect(screen.getByText('с акцизи · trends.sources.oilBulletin')).toBeInTheDocument();
    expect(screen.getByText('без акцизи · trends.sources.oilBulletin')).toBeInTheDocument();
    expect(screen.getByText(/^1\D?310 EUR\/1000 l$/)).toBeInTheDocument();
});

it('says there are no prices rather than rendering an empty strip', () => {
    answer([]);
    render(<PricesTodayStrip tenantSlug="farm" channelKey="crop:wheat" />);
    expect(screen.getByText(`${P}.noPrices`)).toBeInTheDocument();
});

it('a pending or failed read renders nothing', () => {
    tenantSwr.mockImplementation(() => ({ data: undefined, error: new Error('403') }));
    const { container } = render(<PricesTodayStrip tenantSlug="farm" channelKey="crop:wheat" />);
    expect(container).toBeEmptyDOMElement();
});

it('a channel with no price series never asks', () => {
    tenantSwr.mockImplementation(() => ({ data: undefined }));
    for (const key of ['oblast:varna', 'crop:rapeseed', undefined]) {
        const { container, unmount } = render(<PricesTodayStrip tenantSlug="farm" channelKey={key} />);
        expect(container).toBeEmptyDOMElement();
        unmount();
    }
    expect(tenantSwr.mock.calls.every((c) => c[0] === null)).toBe(true);
});

it('maps exactly the nine chartable channels to a commodity', () => {
    expect(
        ['wheat', 'maize', 'barley', 'sunflower'].map((c) => channelPriceCommodity(`crop:${c}`)),
    ).toEqual(['wheat', 'maize', 'barley', 'sunflower']);
    expect(
        ['diesel', 'urea', 'dap', 'map', 'ammonium-nitrate'].map((c) =>
            channelPriceCommodity(`input:${c}`),
        ),
    ).toEqual(['diesel', 'urea', 'dap', 'map', 'ammonium-nitrate']);
    expect(channelPriceCommodity('crop:rapeseed')).toBeNull();
    expect(channelPriceCommodity('oblast:sofia')).toBeNull();
    expect(channelPriceCommodity(null)).toBeNull();
});
