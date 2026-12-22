/**
 * The portfolio does not offer the drill-down card to somebody whose click
 * would answer 404. The page decides, so this runs the real page and renders
 * what it sends to the dashboard.
 */
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { setViewport, restoreViewport, type Viewport } from './viewport';

const getOrgCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({ getOrgCtx: () => getOrgCtx() }));
jest.mock('@/app-layer/usecases/portfolio', () => ({
    getPortfolioOverview: async () => ({ summary: {}, tenantHealth: [], trends: {} }),
}));
jest.mock('@/app-layer/usecases/org-dashboard-widgets', () => ({
    listOrgDashboardWidgets: async () => [
        { id: 'w1', type: 'TENANT_LIST' },
        { id: 'w2', type: 'DRILLDOWN_CTAS' },
    ],
}));
jest.mock('@/app/org/[orgSlug]/(app)/PortfolioDashboard', () => ({
    PortfolioDashboard: ({ initialWidgets }: { initialWidgets: Array<{ id: string; type: string }> }) => (
        <ul>{initialWidgets.map((w) => <li key={w.id}>{w.type}</li>)}</ul>
    ),
}));

import PortfolioOverviewPage from '@/app/org/[orgSlug]/(app)/page';
import { getOrgPermissions } from '@/lib/permissions';

describe.each<Viewport>(['mobile', 'desktop'])('the drill-down card (%s)', (viewport) => {
    beforeEach(() => setViewport(viewport));
    afterEach(restoreViewport);

    it.each([
        ['ORG_ADMIN', ['TENANT_LIST', 'DRILLDOWN_CTAS']],
        ['ORG_READER', ['TENANT_LIST']],
    ] as const)('%s sees %j', async (role, expected) => {
        getOrgCtx.mockResolvedValue({ permissions: getOrgPermissions(role) });
        render(await PortfolioOverviewPage({ params: Promise.resolve({ orgSlug: 'acme' }) }));
        expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(expected);
    });
});
