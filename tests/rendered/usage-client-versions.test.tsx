/**
 * The «Използване» page's app versions and busiest parts (#3865).
 *
 * Desktop: the real `<table>`, whose rows are what the operator reads.
 */
import { render, screen, within } from '@testing-library/react';
import * as React from 'react';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/platform/admin/usage',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'platform' }),
    notFound: () => {
        throw new Error('NOT_FOUND');
    },
}));
jest.mock('next-intl/server', () => ({ getTranslations: async () => (k: string) => k }));
jest.mock('@/app-layer/context', () => ({ getTenantCtx: jest.fn() }));
jest.mock('@/lib/auth/platform-support', () => ({ isPlatformTenant: (slug: string) => slug === 'platform' }));
jest.mock('@/app-layer/usecases/usage-insights', () => ({ getUsageInsights: jest.fn() }));
jest.mock('@/app-layer/usecases/dsa-recipients', () => ({ getDsaRecipientSummary: jest.fn() }));
jest.mock('@/app-layer/usecases/client-usage', () => ({ getClientUsage: jest.fn() }));

import { getTenantCtx } from '@/app-layer/context';
import { getClientUsage, type ClientUsage } from '@/app-layer/usecases/client-usage';
import { getDsaRecipientSummary } from '@/app-layer/usecases/dsa-recipients';
import { getUsageInsights } from '@/app-layer/usecases/usage-insights';
import { ClientUsageTables } from '@/app/t/[tenantSlug]/(app)/admin/usage/UsageConsoleClient';
import UsageAdminPage from '@/app/t/[tenantSlug]/(app)/admin/usage/page';

import { restoreViewport, setViewport } from './viewport';

const USAGE: ClientUsage = {
    available: true,
    days: 30,
    totalRequests: 12,
    byClient: [
        { client: 'ios/1.0', device: 'unknown', requests: 7 },
        { client: 'unknown', device: 'desktop', requests: 4 },
        { client: 'other', device: 'mobile', requests: 1 },
    ],
    topRoutes: [{ method: 'GET', route: 'journal', requests: 12 }],
};

beforeEach(() => setViewport('desktop'));
afterEach(restoreViewport);

const rowTexts = (table: HTMLElement) =>
    within(table)
        .getAllByRole('row')
        .slice(1)
        .map((r) => r.textContent);

describe('ClientUsageTables', () => {
    it('lists requests by version and device, and by route', () => {
        render(<ClientUsageTables usage={USAGE} />);
        const [clients, routes] = screen.getAllByRole('table');
        expect(rowTexts(clients)).toEqual([
            'ios/1.0Not stated7',
            'Website or no versionComputer4',
            'Unrecognised programPhone1',
        ]);
        expect(rowTexts(routes)).toEqual(['GET journal12']);
        expect(screen.getByText('Last 30 days. Requests in total: 12')).toBeInTheDocument();
    });

    it('says the counter could not be read, which is not "no requests"', () => {
        const empty = { ...USAGE, totalRequests: 0, byClient: [], topRoutes: [] };
        const { rerender } = render(<ClientUsageTables usage={{ ...empty, available: false }} />);
        expect(screen.getByText(/cannot be read right now/)).toBeInTheDocument();
        rerender(<ClientUsageTables usage={empty} />);
        expect(screen.getByText('No requests have been counted yet.')).toBeInTheDocument();
        expect(screen.queryByRole('table')).toBeNull();
    });
});

describe('the page', () => {
    const open = (tenantSlug: string) =>
        UsageAdminPage({ params: Promise.resolve({ tenantSlug }), searchParams: Promise.resolve({}) });

    beforeEach(() => {
        jest.mocked(getTenantCtx).mockResolvedValue({ permissions: { canAdmin: true } } as never);
        jest.mocked(getUsageInsights).mockResolvedValue({
            days: 30, totalEvents: 0, byFarm: [], byScreen: [], byAction: [],
        });
        jest.mocked(getDsaRecipientSummary).mockResolvedValue({ months: [], monthsRequired: 6, average: null } as never);
        jest.mocked(getClientUsage).mockReset().mockResolvedValue(USAGE);
    });

    it('shows the versions on the platform farm, even with telemetry off', async () => {
        render(await open('platform'));
        expect(screen.getByText('ios/1.0')).toBeInTheDocument();
    });

    it("is not there on another farm, or for a member who is not an administrator", async () => {
        await expect(open('acme')).rejects.toThrow('NOT_FOUND');
        jest.mocked(getTenantCtx).mockResolvedValue({ permissions: { canAdmin: false } } as never);
        await expect(open('platform')).rejects.toThrow('NOT_FOUND');
        expect(getClientUsage).not.toHaveBeenCalled();
    });
});
