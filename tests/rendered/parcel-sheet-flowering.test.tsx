/** The note about a crop in flower, where a phone plans a spraying (#4110). */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react';

jest.mock('next-intl', () => {
    const t = Object.assign((key: string) => key, { has: () => false });
    return { useTranslations: () => t, useLocale: () => 'bg', useFormatter: () => ({ number: String }) };
});
jest.mock('next/navigation', () => ({
    useParams: () => ({ tenantSlug: 'acme' }),
    useRouter: () => ({ back: jest.fn(), push: jest.fn() }),
    usePathname: () => '/',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantHref: () => (path: string) => path,
    useTenantApiUrl: () => (path: string) => path,
    useTenantContext: () => ({ tenantSlug: 'acme' }),
}));

import { ParcelDetailSheet } from '@/components/ui/map/ParcelDetailSheet';
import { TooltipProvider } from '@/components/ui/tooltip';
import { mobileOnly, restoreViewport } from './viewport';

const realFetch = global.fetch;
beforeEach(() => {
    mobileOnly('on a computer the spraying form is beside the map, tested in locations-split-merge');
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => [] })) as unknown as typeof fetch;
});
afterEach(() => {
    restoreViewport();
    global.fetch = realFetch;
});

async function open(cropType: string) {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider>
                <ParcelDetailSheet open onOpenChange={() => {}} parcel={{ id: 'p1', name: 'Synthetic parcel', cropType }} locationId="l1" />
            </TooltipProvider>
        </QueryClientProvider>,
    );
    await act(async () => {});
}

it('is there for a product on a crop bees go to, and gone for a fertiliser', async () => {
    await open('Рапица');
    expect(screen.getByTestId('flowering-note')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: 'parcelSheet.kindFertilizer' }));
    expect(screen.queryByTestId('flowering-note')).toBeNull();
});

it('is not there for wheat', async () => {
    await open('Пшеница');
    expect(document.getElementById('parcel-sheet-item-name')).not.toBeNull();
    expect(screen.queryByTestId('flowering-note')).toBeNull();
});
