/**
 * Counts, amounts and labels a screen shows follow the viewer's language
 * (#3879). Each case reads the rendered text in Bulgarian AND English: the
 * tables printed the browser's grouping, rent was always Bulgarian, and the
 * roles, statuses and organisation tiles were English for everybody.
 *
 * `NB` is the no-break space Bulgarian groups thousands with.
 */
import * as React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SWRConfig } from 'swr';
import { setTestLocale, type TestLocale } from '../helpers/bilingual-intl';
import { restoreViewport, setViewport } from './viewport';

jest.mock('next-intl', () =>
    (require('../helpers/bilingual-intl') as typeof import('../helpers/bilingual-intl')).bilingualIntl(),
);
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn(), back: jest.fn() }),
    usePathname: () => '/t/acme/dashboard',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme', id: 'a1', parcelId: 'p1' }),
}));
jest.mock('@/components/layout/use-calendar-badge', () => ({ useCalendarBadge: () => undefined }));
jest.mock('@/components/command-palette/command-palette-provider', () => ({
    ...jest.requireActual('@/components/command-palette/command-palette-provider'),
    useCommandPalette: () => ({ open: jest.fn() }),
}));
let answers: Record<string, unknown> = {};
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({ data: key ? answers[key] : undefined, error: undefined, isLoading: false, mutate: jest.fn() }),
    usePrefetchTenant: () => () => {},
}));

import { PortfolioDashboard } from '@/app/org/[orgSlug]/(app)/PortfolioDashboard';
import type { PortfolioData } from '@/app/org/[orgSlug]/(app)/widget-dispatcher';
import { DEFAULT_ORG_DASHBOARD_PRESET } from '@/app-layer/usecases/org-dashboard-presets';
import type { OrgDashboardWidgetDto } from '@/app-layer/schemas/org-dashboard-widget.schemas';
import ApiKeysPage from '@/app/t/[tenantSlug]/(app)/admin/api-keys/page';
import AssetDetailPage from '@/app/t/[tenantSlug]/(app)/assets/[id]/page';
import { LocationsClient } from '@/app/t/[tenantSlug]/(app)/locations/LocationsClient';
import ParcelHistoryPage from '@/app/t/[tenantSlug]/(app)/parcels/[parcelId]/page';
import { PlantingBoard } from '@/app/t/[tenantSlug]/(app)/planning/[cropPlanId]/PlantingBoard';
import { RentYearClient } from '@/app/t/[tenantSlug]/(app)/rent/year/RentYearClient';
import { SidebarContent } from '@/components/layout/SidebarNav';
import { TenantSwitcher } from '@/components/layout/tenant-switcher';
import { TruncationBanner } from '@/components/ui/TruncationBanner';
import { ParcelLeasePanel } from '@/components/ui/map/ParcelLeasePanel';
import { RentRollCard, type RentRollData } from '@/components/ui/map/RentRollCard';
import { TableLoadMoreFooter } from '@/components/ui/table-load-more-footer';
import { PaginationControls } from '@/components/ui/table/pagination-controls';
import { useBulkDelete } from '@/components/ui/table/use-bulk-delete';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getPermissionsForRole } from '@/lib/permissions';
import { TenantProvider, type TenantContextValue } from '@/lib/tenant-context-provider';

const NB = '\u00A0';
const both = (bg: string[], en: string[]): [TestLocale, string[]][] => [['bg', bg], ['en', en]];
const text = () => document.body.textContent ?? '';
const expectAll = (parts: string[]) => parts.forEach((p) => expect(text()).toContain(p));

beforeEach(() => setViewport('desktop'));
afterEach(() => {
    restoreViewport();
    setTestLocale('en');
    answers = {};
});

const TENANT = {
    tenantId: 't1', tenantSlug: 'acme', tenantName: 'Синт Стопанство', role: 'OWNER', currencySymbol: '€',
    permissions: { canRead: true, canWrite: true, canAdmin: true, canAudit: true, canExport: true },
    appPermissions: getPermissionsForRole('OWNER'),
} as unknown as TenantContextValue;

const mount = (ui: React.ReactElement) =>
    render(
        <SWRConfig value={{ provider: () => new Map() }}>
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <TooltipProvider>
                    <TenantProvider value={TENANT}>{ui}</TenantProvider>
                </TooltipProvider>
            </QueryClientProvider>
        </SWRConfig>,
    );

it.each(both(
    [`1${NB}001–1${NB}050`, `12${NB}345`],
    ['1,001–1,050', '12,345'],
))('the page counts under a table in %s', (locale, parts) => {
    setTestLocale(locale);
    mount(<PaginationControls page={21} pageSize={50} totalCount={12345} onPageChange={jest.fn()} />);
    expectAll(parts);
});

it.each(both([`5${NB}000`], ['5,000']))('the "first N rows" banner in %s', (locale, parts) => {
    setTestLocale(locale);
    mount(<TruncationBanner truncated cap={5000} />);
    expectAll(parts);
});

it.each(both(
    [`1${NB}200`, `3${NB}400`, 'елементи'],
    ['1,200', '3,400', 'items'],
))('the "load more" button in %s', (locale, parts) => {
    setTestLocale(locale);
    mount(<TableLoadMoreFooter hasMore visibleCount={1200} totalCount={3400} onLoadMore={jest.fn()} />);
    expectAll(parts);
});

function BulkProbe({ n }: { n: number }) {
    const { triggerByIds, dialog } = useBulkDelete<{ id: string }>({
        entitySingular: 'ред', entityPlural: 'реда', onDelete: jest.fn(),
    });
    return <><button onClick={() => triggerByIds(Array.from({ length: n }, (_, k) => String(k)))}>open</button>{dialog}</>;
}

it.each(both([`Изтриване на реда (1${NB}200)?`], ['Delete 1,200 реда?']))('the bulk delete question in %s', async (locale, parts) => {
    setTestLocale(locale);
    mount(<BulkProbe n={1200} />);
    fireEvent.click(screen.getByText('open'));
    await waitFor(() => expectAll(parts));
    if (locale === 'bg') expect(text()).not.toContain('Delete');
});

it.each(both(
    ['Изтриване на 1 ред?', 'Избраният запис ще бъде премахнат'],
    ['Delete 1 ред?', 'This removes the selected item'],
))('the question about ONE row in %s', async (locale, parts) => {
    setTestLocale(locale);
    mount(<BulkProbe n={1} />);
    fireEvent.click(screen.getByText('open'));
    await waitFor(() => expectAll(parts));
    expect(text()).not.toContain('избраните');
});

it.each(both(
    [`1${NB}200,5 €/дка`, '01.10.2025 – 30.09.2030'],
    ['1,200.5 €/dca', '01 Oct 2025 – 30 Sept 2030'],
))('a contract on the map in %s', (locale, parts) => {
    setTestLocale(locale);
    answers = {
        '/locations/l1/parcels/p1/leases': { leases: [{
            id: 'ls1', lessorName: 'Синт Наемодател', lessorEik: null, kind: 'ARENDA', rentAmount: '1200.5', rentUnit: '€/дка',
            startDate: '2025-10-01T00:00:00.000Z', endDate: '2030-09-30T00:00:00.000Z', documentRef: null, notes: null,
        }] },
    };
    mount(<ParcelLeasePanel locationId="l1" parcelId="p1" />);
    expectAll(parts);
    expect(text()).not.toContain('2025-10-01');
});

it.each(both(['12.10.2025'], ['12 Oct 2025']))("a parcel's history dates in %s", (locale, parts) => {
    setTestLocale(locale);
    answers = {
        '/agro/parcels/p1/history': {
            parcel: { id: 'p1', name: 'Синт парцел', cropType: null },
            cropSeasons: [{ id: 'cs1', year: 2026, cropType: 'Wheat', sownAt: '2025-10-12T00:00:00.000Z', harvestedAt: null, notes: null }],
            operations: [], weedObservations: [],
        },
    };
    mount(<ParcelHistoryPage />);
    expectAll(parts);
    expect(text()).not.toContain('2025-10-12');
});

const ROLL: RentRollData = {
    totalLeasedDca: 1234.5,
    totals: [
        { unit: '€/дка', total: 1234.5, paid: 0, outstanding: 1234.5 },
        { unit: 'кг/дка', total: 2500, paid: 0, outstanding: 2500 },
    ],
    activeLeaseCount: 1, lessorCount: 1, seasonYear: 2026, truncated: false, leaseCap: 2000,
    byLessor: [], expiringSoon: [],
};

it.each(both(
    [`1${NB}234,5 €`, `2${NB}500 кг`],
    ['1,234.5 €', '2,500 kg'],
))('the rent card in %s', (locale, parts) => {
    setTestLocale(locale);
    mount(<RentRollCard data={ROLL} hasLeases />);
    expectAll(parts);
    if (locale === 'en') expect(text()).not.toContain('кг');
});

it.each(both(
    [`1${NB}250,5 EUR · 2${NB}000 кг`],
    ['1,250.5 EUR · 2,000 kg'],
))('«Рента за година» in %s', (locale, parts) => {
    setTestLocale(locale);
    const year = new Date().getFullYear();
    const sums = { areaDca: 10, rentEur: 1250.5, rentKg: 2000, rentKgInEur: null, paidEur: 0, paidKg: 0, dueEur: 1250.5, dueKg: 2000 };
    answers = {
        [`/arenda/rent?year=${year}`]: {
            seasonYear: year, producePricePerTonneEur: null, totals: sums, unresolved: [], truncated: false, leaseCap: 2000,
            options: { leases: [], localities: [], landCategories: [] },
            owners: [{ ownerId: 'o1', fullName: 'Синт Иванов', deceased: false, lines: [], paidToDeceased: [], ...sums }],
        },
    };
    mount(<RentYearClient canWrite={false} />);
    expect(screen.getByText('Синт Иванов')).toBeInTheDocument();
    expectAll(parts);
});

it.each(both(['Собственик'], ['Owner']))('the role in the sidebar in %s', (locale, parts) => {
    setTestLocale(locale);
    mount(<SidebarContent user={{ name: 'Синт' }} onLogout={jest.fn()} />);
    expectAll(parts);
    expect(text()).not.toContain('OWNER');
});

it.each(both(['Собственик'], ['Owner']))('the role in the farm picker in %s', async (locale, parts) => {
    setTestLocale(locale);
    mount(<TenantSwitcher memberships={[
        { slug: 'acme', role: 'OWNER', tenantId: 't1' }, { slug: 'beta', role: 'READER', tenantId: 't2' },
    ]} />);
    fireEvent.click(screen.getAllByRole('button')[0]);
    await waitFor(() => expectAll(parts));
});

it.each(both(['Активен'], ['Active']))('a block\'s status on «Карта» in %s', (locale, parts) => {
    setTestLocale(locale);
    answers = new Proxy({}, {
        get: (_t, key: string) => (key.startsWith('/locations') && !key.includes('/', 1)
            ? [{ id: 'loc-1', name: 'Синт блок', kind: 'FIELD', status: 'ACTIVE' }] : undefined),
    });
    mount(<LocationsClient tenantSlug="acme" />);
    const row = screen.getByText('Синт блок').closest('tr');
    expect(row).not.toBeNull();
    parts.forEach((p) => expect(within(row!).getByText(p)).toBeInTheDocument());
    expect(text()).not.toContain('ACTIVE');
});

it.each(both(
    [`12${NB}500,5`, `80${NB}000`, '350,5', `1${NB}450,5`],
    ['12,500.5', '80,000', '350.5', '1,450.5'],
))('the planting board in %s', (locale, parts) => {
    setTestLocale(locale);
    const day = '2026-04-15T00:00:00.000Z';
    answers = {
        '/planning/crop-plans/p1?include=progress': {
            plan: { id: 'p1', name: 'Синт план' },
            progress: [{
                plantingId: 'pl1', successionNumber: 1, method: 'DIRECT_SEED', status: 'PLANNED', parcel: null,
                planned: { sowDate: day, transplantDate: null, harvestStartDate: null, harvestEndDate: null },
                actual: { SOW: null, TRANSPLANT: null, HARVEST: null }, plannedYieldKgPerHa: 3505,
            }],
        },
        '/planning/plantings?cropPlanId=p1': [{ id: 'pl1', seedQuantityGrams: '12500.5', plantCount: 80000 }],
        '/planning/plantings/pl1/gdd': { totalGdd: 1450.5, baseTempC: 5, targetGdd: null, days: [{}] },
    };
    mount(<PlantingBoard tenantSlug="acme" cropPlanId="p1" />);
    expectAll(parts);
});

it.each(both([`12${NB}500,5`], ['12,500.5']))('what a machine cost in %s', async (locale, parts) => {
    setTestLocale(locale);
    const asset = { id: 'a1', name: 'Синт трактор', type: 'TRACTOR', status: 'ACTIVE', purchaseCost: '12500.5' };
    const realFetch = global.fetch;
    global.fetch = jest.fn(async (url: string) => ({
        ok: true, status: 200, json: async () => (String(url).endsWith('/assets/a1') ? asset : []),
    })) as unknown as typeof fetch;
    try {
        await React.act(async () => {
            mount(<AssetDetailPage />);
        });
        await waitFor(() => expectAll(parts));
        expect(text()).toContain('€');
        expect(text()).not.toContain('TRACTOR');
    } finally {
        global.fetch = realFetch;
    }
});

it.each(both(['четене', 'запис'], ['read', 'write']))('what an API key may do in %s', async (locale, parts) => {
    setTestLocale(locale);
    const realFetch = global.fetch;
    const key = {
        id: 'k1', name: 'Синт ключ', keyPrefix: 'iflk_synthet', scopes: ['tasks:read', 'tasks:write'], expiresAt: null,
        revokedAt: null, lastUsedAt: null, lastUsedIp: null, createdById: 'u1', createdAt: '2026-04-15T00:00:00.000Z',
        createdBy: { id: 'u1', name: 'Синт', email: 'synthetic@example.com' },
    };
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => [key] })) as unknown as typeof fetch;
    try {
        mount(<ApiKeysPage />);
        await waitFor(() => expect(text()).toContain('Синт ключ'));
        parts.forEach((p) => expect(text().toLowerCase()).toContain(p));
        expect(text()).not.toContain('tasks:read');
    } finally {
        global.fetch = realFetch;
    }
});

const PORTFOLIO: PortfolioData = {
    orgSlug: 'acme-org',
    summary: {
        organizationId: 'o1', organizationSlug: 'acme-org', generatedAt: '2026-05-03T00:00:00Z',
        tenants: { total: 7, snapshotted: 1500, pending: 0 },
        evidence: { total: 120, overdue: 9, dueSoon7d: 2300 },
        tasks: { open: 0, overdue: 0 },
        rag: { green: 3, amber: 2, red: 1, pending: 0 },
    },
    tenantHealth: [{
        tenantId: 't1', slug: 'acme', name: 'Синт Стопанство', drillDownUrl: '/t/acme/dashboard',
        hasSnapshot: true, snapshotDate: '2026-05-01', overdueEvidence: 1200, rag: 'RED',
    }],
    trends: { organizationId: 'o1', daysRequested: 30, daysAvailable: 0, rangeStart: '2026-04-03', rangeEnd: '2026-05-03', tenantsAggregated: 1, dataPoints: [] },
};
const PRESET = [
    ...DEFAULT_ORG_DASHBOARD_PRESET,
    { ...DEFAULT_ORG_DASHBOARD_PRESET[1], title: 'My own title' },
].map((w, i) => ({ ...w, id: `w${i}`, organizationId: 'o1', createdAt: '', updatedAt: '' })) as unknown as OrgDashboardWidgetDto[];

it.each(both(
    ['Просрочени доказателства', 'Наематели', 'Разпределение по състояние', 'Състояние на наемателите',
        'Към подробностите', `2${NB}300 със срок до 7 дни`, `1${NB}500 с данни`, 'В норма', 'С риск', 'Критично', `1${NB}200`],
    ['Overdue Evidence', 'Tenants', 'Tenant Health Distribution', 'Drill-down', '2,300 due within 7 days',
        '1,500 snapshotted', 'Healthy', 'At risk', 'Critical', '1,200'],
))('the organisation dashboard, seeded with English titles, in %s', (locale, parts) => {
    setTestLocale(locale);
    mount(<PortfolioDashboard initialWidgets={PRESET} data={PORTFOLIO} canEdit />);
    expectAll(parts);
    // A title a person typed is shown as typed.
    expect(text()).toContain('My own title');
    if (locale === 'bg') {
        for (const english of ['Overdue Evidence', 'Tenant Health', 'Drill-down', 'Healthy', 'RED', 'snapshotted']) {
            expect(text()).not.toContain(english);
        }
    }
});
