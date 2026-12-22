import { notFound } from 'next/navigation';

import { getOrgCtx } from '@/app-layer/context';
import { getPortfolioOverview } from '@/app-layer/usecases/portfolio';
import { listOrgDashboardWidgets } from '@/app-layer/usecases/org-dashboard-widgets';
import { toPlainJson } from '@/lib/server/to-plain-json';

import { PortfolioDashboard } from './PortfolioDashboard';

/**
 * Epic O-4 + Epic 41 — portfolio overview (CISO landing page).
 *
 * Server-rendered shell + client island for the configurable widget
 * surface. The server fetches:
 *
 *   1. Persisted widget rows for the org via
 *      `listOrgDashboardWidgets(ctx)`. Source of truth for layout +
 *      composition.
 *   2. Live portfolio data via `getPortfolioOverview(ctx)` —
 *      tenant list, latest snapshots, 90-day trends. The dispatcher
 *      maps each widget row to the right slice.
 *
 * Both are handed to the `<PortfolioDashboard>` client component
 * which owns:
 *   - widget state (initialized from server data)
 *   - edit-mode toggle (ORG_ADMIN only via `canConfigureDashboard`)
 *   - drag/resize → PATCH wiring
 *   - add-widget → POST wiring
 *   - delete-widget → DELETE wiring
 *
 * Read access is gated by `canViewPortfolio`; widget configuration
 * by `canConfigureDashboard`. Both are existing flags on
 * `OrgPermissionSet` — see `src/lib/permissions.ts`.
 */
export const dynamic = 'force-dynamic';

interface PageProps {
    params: Promise<{ orgSlug: string }>;
}

export default async function PortfolioOverviewPage({ params }: PageProps) {
    const { orgSlug } = await params;

    let ctx;
    try {
        ctx = await getOrgCtx({ orgSlug });
    } catch {
        notFound();
    }

    // Fetch widgets + live portfolio data concurrently. Both reads
    // are org-scoped; the `getPortfolioData` helper memoises tenants
    // + snapshots within the request scope so the parallel reads
    // don't duplicate.
    const [widgets, overview] = await Promise.all([
        listOrgDashboardWidgets(ctx),
        getPortfolioOverview(ctx, { trendDays: 90 }),
    ]);

    // The drill-down widget only links to a page that answers 404 without this
    // permission, so somebody who does not hold it is not sent the widget.
    const visibleWidgets = ctx.permissions.canDrillDown
        ? widgets
        : widgets.filter((w) => w.type !== 'DRILLDOWN_CTAS');

    return (
        <PortfolioDashboard
            initialWidgets={toPlainJson(visibleWidgets)}
            data={toPlainJson({
                summary: overview.summary,
                tenantHealth: overview.tenantHealth,
                trends: overview.trends,
                orgSlug,
            })}
            canEdit={ctx.permissions.canConfigureDashboard}
        />
    );
}
