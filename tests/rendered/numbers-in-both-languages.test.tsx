/**
 * Grain, costs, Борса, the calculator's money and chart dates, rendered in
 * both languages (#3854, #3864).
 *
 * Text is compared with every no-break space turned into an ordinary one, so
 * the expectations stay readable; `number-format-locale.test.ts` pins the code
 * points.
 */
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setTestLocale, type TestLocale } from '../helpers/bilingual-intl';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/exchange',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/realtime/use-realtime', () => ({ __esModule: true, useRealtime: () => undefined }));

let mockSwr: unknown;
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: mockSwr, isLoading: false, mutate: jest.fn() }),
    usePrefetchTenant: () => () => {},
}));
jest.mock('@/components/exchange/ExchangeMap', () => ({
    __esModule: true,
    EXCHANGE_SIDE_COLORS: { SELL: '#0a0', BUY: '#00a' },
    ExchangeMap: () => null,
}));

import { ExchangeClient } from '@/app/t/[tenantSlug]/(app)/exchange/ExchangeClient';
import { ContractBookTotals } from '@/app/t/[tenantSlug]/(app)/grain/contracts/ContractBookTotals';
import { ContractProgressCell } from '@/app/t/[tenantSlug]/(app)/grain/contracts/ContractFulfilmentCell';
import { AnimatedNumber } from '@/components/ui/animated-number';
import { TenantProvider, useExactMoneyFormatter } from '@/lib/tenant-context-provider';

function show(locale: TestLocale, node: React.ReactNode): string {
    setTestLocale(locale);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
        <QueryClientProvider client={client}>
            <TenantProvider
                value={
                    { tenantSlug: 'acme', tenantName: 'Acme', currencySymbol: '€' } as unknown as React.ComponentProps<
                        typeof TenantProvider
                    >['value']
                }
            >
                <TooltipProvider>{node}</TooltipProvider>
            </TenantProvider>
        </QueryClientProvider>,
    );
    return (document.body.textContent ?? '').replace(/\u00A0/g, ' ');
}

beforeEach(() => setViewport('desktop'));
afterEach(() => {
    restoreViewport();
    setTestLocale('en');
});

const TOTALS = [
    { currency: 'EUR', contractCount: 2, contractedTonnes: '12500.125', contractValue: '2500000.5', unpricedCount: 0 },
];

it.each<[TestLocale, string, string]>([
    ['en', '2,500,000.5', '12,500.125'],
    ['bg', '2 500 000,5', '12 500,125'],
])('contract totals in %s', (locale, value, tonnes) => {
    const text = show(locale, <ContractBookTotals totals={TOTALS} />);
    expect(text).toContain(value);
    expect(text).toContain(tonnes);
});

it.each<[TestLocale, string, string]>([
    ['en', '1,234.5', '12,500'],
    ['bg', '1 234,5', '12 500'],
])('contract deliveries in %s', (locale, delivered, contracted) => {
    const text = show(
        locale,
        <ContractProgressCell
            volumeTonnes="12500"
            fulfilment={{
                contractId: 'c1',
                deliveredTonnes: '1234.5',
                remainingTonnes: '11265.5',
                progressPct: 9.9,
                complete: false,
                deliveryCount: 1,
            }}
        />,
    );
    expect(text).toContain(delivered);
    expect(text).toContain(contracted);
});

it.each<[TestLocale, string]>([
    ['en', '€18,750.5'],
    ['bg', '18 750,5 €'],
])('the exact money formatter in %s', (locale, expected) => {
    function Money() {
        return <p>{useExactMoneyFormatter()(18750.5)}</p>;
    }
    expect(show(locale, <Money />)).toBe(expected);
});

it.each<[TestLocale, string]>([
    ['en', '12,500'],
    ['bg', '12 500'],
])('a KPI number takes the viewer locale, not the host one, in %s', (locale, expected) => {
    expect(show(locale, <AnimatedNumber value={12500} animate={false} />)).toBe(expected);
});

describe('Борса', () => {
    const offer = {
        id: 'o1', kind: 'CULTURE', side: 'SELL', commodity: 'wheat', quantityTonnes: '12500.125',
        pricePerTonne: '1320.5', priceCurrency: 'EUR', regionCode: 'BG-16', regionName: 'Plovdiv',
        lat: 42, lon: 24, description: null, sellerDisplayName: null, status: 'ACTIVE',
        createdAt: '', expiresAt: null, isOwn: false,
    };

    it.each<[TestLocale, string, string]>([
        // The row keeps all three decimals; the ticker is a rounded total.
        ['en', '12,500.125 t · 1,320.5 €/t', '12,500 t offered'],
        ['bg', '12 500,125 т · 1 320,5 €/т', '12 500 т · 1 оферти'],
    ])('listing rows and the ticker in %s', (locale, row, ticker) => {
        mockSwr = { rows: [offer], nextCursor: null };
        const text = show(locale, <ExchangeClient publicProfileEnabled={false} />);
        expect(text).toContain(row);
        expect(text).toContain(ticker);
        expect(screen.queryByText('12500.125')).toBeNull();
    });
});
