/** «Цената на ечемика»: the prices open on the crop in the address (#3897). */
import { render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import { readCatalogue } from '../helpers/catalogue';
import { restoreViewport, setViewport } from './viewport';

let mockSearch = new URLSearchParams();
jest.mock('next/navigation', () => ({
    useSearchParams: () => mockSearch,
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/trends',
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    usePermissions: () => ({ admin: { manage: false } }),
    useTenantContext: () => ({ tenantSlug: 'acme', permissions: { canAdmin: false } }),
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
}));
const mockAsked: string[] = [];
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => {
        if (key) mockAsked.push(key);
        return { data: undefined, error: undefined, isLoading: true, mutate: jest.fn() };
    },
}));

import { PricesTab } from '@/components/trends/PricesTab';
import { TooltipProvider } from '@/components/ui/tooltip';

const page = () => (
    <NextIntlClientProvider locale="en" messages={readCatalogue('en')}>
        <TooltipProvider><PricesTab /></TooltipProvider>
    </NextIntlClientProvider>
);
const prices = () => mockAsked.filter((key) => key.includes('trends/prices')).at(-1);

afterEach(restoreViewport);
beforeEach(() => {
    setViewport('desktop');
    mockAsked.length = 0;
});

it('reads the crop asked for, and another when another is asked for', () => {
    mockSearch = new URLSearchParams('commodity=barley');
    const { rerender } = render(page());
    expect(prices()).toContain('barley');
    mockSearch = new URLSearchParams('commodity=urea');
    rerender(page());
    // Of another category: the category follows.
    expect(prices()).toContain('urea');
});

it('a crop with no prices, or no crop, opens as before', () => {
    for (const search of ['commodity=rapeseed', 'commodity=<b>', '']) {
        mockSearch = new URLSearchParams(search);
        const { unmount } = render(page());
        expect(prices()).toContain('wheat');
        unmount();
    }
    expect(screen.queryByText('<b>')).toBeNull();
});
