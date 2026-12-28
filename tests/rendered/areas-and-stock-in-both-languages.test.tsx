/**
 * An area, a stock quantity and a dose follow the reader's language (#3879).
 * These put the number itself, or a `Math.round`, into the text, so a Bulgarian
 * read «12.5 ha» on the map and «40.25 t» in the store.
 */
import * as React from 'react';
import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { setTestLocale, type TestLocale } from '../helpers/bilingual-intl';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/journal',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme' }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    useTenantContext: () => ({ tenantName: 'Acme', tenantSlug: 'acme', currencySymbol: '€' }),
    usePermissions: () => ({ reports: { export: true } }),
}));
let mockSwr: unknown;
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: () => ({ data: mockSwr, isLoading: false, mutate: jest.fn() }),
    usePrefetchTenant: () => () => {},
}));
// WebGL does not run here: only the labels are wanted.
jest.mock('react-map-gl/maplibre', () => {
    const Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;
    return { __esModule: true, default: Box, Map: Box, Source: Box, Layer: () => null, Marker: Box };
});

import { useChannelPostText } from '@/app/t/[tenantSlug]/(app)/channels/channel-post-text';
import { MaintenanceTab } from '@/app/t/[tenantSlug]/(app)/assets/[id]/MaintenanceTab';
import { TraceEvidenceClient } from '@/app/t/[tenantSlug]/(app)/inventory/lots/[lotId]/trace/TraceEvidenceClient';
import { JournalClient } from '@/app/t/[tenantSlug]/(app)/journal/JournalClient';
import { InquiryModal } from '@/app/t/[tenantSlug]/(app)/exchange/InquiryModal';
import { MyInterestsClient } from '@/app/t/[tenantSlug]/(app)/exchange/my-interests/MyInterestsClient';
import { MyListingsClient } from '@/app/t/[tenantSlug]/(app)/exchange/my-listings/MyListingsClient';
import { ThreadsClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/ThreadsClient';
import { ThreadClient } from '@/app/t/[tenantSlug]/(app)/exchange/threads/[threadId]/ThreadClient';
import { FileDropzone } from '@/components/ui/FileDropzone';
import { MapCanvas } from '@/components/ui/map/MapCanvas';
import { SprayJobCompletionCard } from '@/components/ui/map/SprayJobCompletionCard';
import { TooltipProvider } from '@/components/ui/tooltip';

function show(locale: TestLocale, node: React.ReactNode) {
    setTestLocale(locale);
    return render(<TooltipProvider>{node}</TooltipProvider>);
}

beforeEach(() => {
    mockSwr = undefined;
    setViewport('desktop');
});
afterEach(() => {
    restoreViewport();
    setTestLocale('en');
});

const LANGUAGES: [TestLocale, (point: string) => string][] = [
    ['en', (s) => s],
    ['bg', (s) => s.replace(/\./g, ',')],
];

describe.each(LANGUAGES)('in %s', (locale, written) => {
    it('the area on a map label', () => {
        const square: [number, number][] = [[25, 43], [25.01, 43], [25.01, 43.01], [25, 43.01], [25, 43]];
        const parcel = { id: 'p1', name: 'P1', areaHa: 12.46, geometry: { type: 'Polygon', coordinates: [square] } };
        const { container } = show(
            locale,
            <MapCanvas parcels={[parcel] as React.ComponentProps<typeof MapCanvas>['parcels']} />,
        );
        expect(container.textContent).toContain(written('12.5 ha'));
    });

    it('the area on the spray completion card', () => {
        const { container } = show(locale, <SprayJobCompletionCard title="S" parcelsDone={2} areaCoveredHa={12.46} />);
        expect(container.textContent).toContain(written('12.5 ha'));
    });

    it("the folded group's area in the diary", async () => {
        const entry = {
            id: 'e1', type: 'INPUT_APPLICATION', title: 'x', status: 'DONE', occurredAt: '2026-03-09T00:00:00.000Z',
            treatment: { treatmentGroupId: 'g1', productName: 'P', parcelCount: 3, totalAreaHa: 1.254, blockNames: ['A'] },
        };
        const { container } = show(
            locale,
            <JournalClient
                initialEntries={[entry] as never}
                initialNextCursor={null}
                initialFilters={{} as never}
                tenantSlug="acme"
                permissions={{ canWrite: true, canAdmin: false } as never}
                grainEnabled={false}
            />,
        );
        await waitFor(() => expect(container.textContent).toContain(written('12.5 ')));
    });

    it("a lot's quantity on hand", () => {
        mockSwr = {
            root: {
                id: 'n1', lotCode: 'BATCH-A', item: { id: 'i1', name: 'Wheat', category: 'HARVESTED_PRODUCE' },
                unitSymbol: 't', quantityOnHand: 40.2505, fields: [],
            },
            ancestors: [], descendants: [], edges: [],
        };
        const { container } = show(locale, <TraceEvidenceClient tenantSlug="acme" lotId="n1" />);
        expect(container.textContent).toContain(written('40.2505 t'));
    });

    it("a machine's meter reading and what its service cost", () => {
        mockSwr = [{
            id: 'm1', kind: 'REPAIR', openedAt: '2026-03-09T00:00:00.000Z', closedAt: null, description: 'x',
            meterAtService: '812.5', cost: '180.75', nextDueAt: null, nextDueMeter: null,
        }];
        const { container } = show(
            locale,
            <MaintenanceTab assetId="a1" canWrite={false} assetStatus="ACTIVE" onStatusChange={() => {}} />,
        );
        expect(container.textContent).toContain(written('812.5'));
        expect(container.textContent).toContain(written('180.75'));
    });

    it('the quantity and price of an offer in a channel', () => {
        setTestLocale(locale);
        const { result } = renderHook(() => useChannelPostText());
        const { body } = result.current({
            body: 'fallback', author: null,
            card: {
                kind: 'LISTING', unavailable: false,
                payload: { commodity: 'wheat', quantityTonnes: '10.500', pricePerTonne: '215.12', priceCurrency: 'EUR' },
            },
        } as never);
        expect(body).toContain(written('10.5 '));
        expect(body).toContain(written('215.12 EUR'));
    });

    it('a file that is too big says so in the language of the page', () => {
        const { container } = show(locale, <FileDropzone onUpload={async () => {}} maxFileSizeMB={2.5} accept="" />);
        const file = new File(['x'], 'plan.pdf', { type: 'application/pdf' });
        Object.defineProperty(file, 'size', { value: 3 * 1024 * 1024 });
        fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
        expect(screen.getByTestId('file-dropzone-hint').textContent).toBe(
            locale === 'bg'
                ? 'plan.pdf: Файлът е твърде голям (макс. 2,5 MB)'
                : 'plan.pdf: File size too big (max 2.5 MB)',
        );
    });
});

/** «Борса» stores `wheat`; outside its own list, that is what a person read. */
describe.each<[TestLocale, string]>([['en', 'Wheat'], ['bg', 'Пшеница']])('the crop of an offer, in %s', (locale, name) => {
    const offer = {
        id: 'o1', side: 'SELL', kind: 'CULTURE', commodity: 'wheat', quantityTonnes: '100', pricePerTonne: '200',
        priceCurrency: 'EUR', regionCode: 'BG-16', regionName: 'Plovdiv', lat: 42, lon: 24, description: null,
        sellerDisplayName: null, status: 'ACTIVE', createdAt: '2026-07-01T00:00:00.000Z', expiresAt: null, isOwn: true,
    };
    const thread = {
        id: 'th1', listingId: 'o1', listingCommodity: 'wheat', listingRegionName: 'Plovdiv', listingQuantityTonnes: '100',
        sellerDisplayName: null, role: 'seller', lastMessageAt: '2026-07-01T00:00:00.000Z', closed: false, blocked: false,
        counterpartyUnavailable: false, hasUnread: false, unreadCount: 0, olderCursor: null, messages: [],
    };
    it.each<[string, unknown, () => React.ReactNode]>([
        ['«Моите заявки»', [{
            id: 'i1', message: 'x', quantityTonnes: null, status: 'PENDING', createdAt: '2026-07-01T00:00:00.000Z',
            counterpartyContact: null, contactSharedAt: null, listing: offer,
        }], () => <MyInterestsClient />],
        ['«Моите обяви»', [{ ...offer, inquiries: [] }], () => <MyListingsClient publicProfileEnabled={false} />],
        ['the messages list', { threads: [thread] }, () => <ThreadsClient exchange directMessages={false} />],
        ['one conversation', thread, () => <ThreadClient threadId="th1" />],
        ['«Заяви интерес»', undefined, () => (
            <InquiryModal
                open
                setOpen={() => {}}
                listing={offer as unknown as React.ComponentProps<typeof InquiryModal>['listing']}
                onSent={() => {}}
            />
        )],
    ])('%s', (_where, data, screenOf) => {
        mockSwr = data;
        show(locale, screenOf());
        expect(document.body.textContent).toContain(name);
        expect(document.body.textContent).not.toMatch(/\bwheat\b/);
    });
});
