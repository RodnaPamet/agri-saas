import { notFound } from 'next/navigation';
import { isNextControlFlow } from '@/lib/auth/suspension-page';
import { unstable_noStore as noStore } from 'next/cache';
import { auth } from '@/auth';
import { getTenantServerContext } from '@/lib/server/tenant-context.server';
import { TenantProvider } from '@/lib/tenant-context-provider';
import { getTenantPlan, getAvailableModulesForTenant } from '@/lib/entitlements-server';
import { hasVisiblePromotions } from '@/app-layer/usecases/promotions';
import { isPlatformTenant } from '@/lib/auth/platform-support';
import { isFeatureEnabled } from '@/lib/feature-flags';

/**
 * This layout depends on auth cookies and database queries — it can never be statically generated.
 * Without this, Next.js attempts static path generation and crashes during compilation.
 */
export const dynamic = 'force-dynamic';

/**
 * Tenant-scoped layout.
 * Resolves tenant context from URL slug and wraps children with TenantProvider.
 * If user has no membership → 404.
 *
 * ARCHITECTURAL NOTE: This layout is the security boundary for tenant permission isolation.
 * It uses noStore() + force-dynamic to guarantee per-request freshness — permissions are
 * NEVER served from a stale cache. The client-side SidebarNav filter is a defense-in-depth
 * layer, not the primary gate.
 */
export default async function TenantLayout({
    children,
    params,
}: {
    children: React.ReactNode;
    params: Promise<{ tenantSlug: string }>;
}) {
    // Prevent Next.js from caching this layout's output between different user sessions.
    // Without this, an admin's server-rendered layout can be stale-served to a reader user.
    noStore();

    const { tenantSlug } = await params;

    // Get current user session
    const session = await auth();
    if (!session?.user?.id) {
        // Middleware should have caught this, but guard here too
        notFound();
    }

    // Resolve tenant context server-side (throws notFound/forbidden if invalid)
    let serverCtx;
    try {
        serverCtx = await getTenantServerContext({
            tenantSlug,
            userId: session.user.id,
        });
    } catch (error) {
        // Next signals `redirect()` and `notFound()` by THROWING, so a bare
        // `catch { notFound() }` converts a redirect into a 404. That matters
        // now that the context resolver sends a suspended account to
        // `/suspended` (#1657): the swallow would have produced exactly the
        // "your farm does not exist" answer the owner's ruling rejected,
        // arriving by accident rather than by decision.
        if (isNextControlFlow(error)) throw error;
        notFound();
    }
    const [
        planRaw, availableModules, promotionsAvailable, googleIntegrationEnabled,
        channelsEnabled, libraryEnabled, referralsEnabled,
    ] =
        await Promise.all([
            getTenantPlan(serverCtx.tenant.id),
            getAvailableModulesForTenant(serverCtx.tenant.id),
            // #12 — same deal for the promotions catalogue: memoised in-process,
            // identical for every tenant, joins the existing Promise.all so it
            // costs no extra latency.
            hasVisiblePromotions(),
            // #2019 — resolved here because there is no client-side flags hook
            // and the two Drive-export buttons are client surfaces, one of
            // which has no server component to pass a prop from. Joins the
            // existing Promise.all for the same reason as the line above.
            isFeatureEnabled('integrations.google', session.user.id),
            // P9.5 (#2939) — the «Канали» sidebar item is rendered by a CLIENT
            // hook, and there is no client-side flags hook by design, so the
            // flag is resolved here and carried on the tenant context. Joins
            // the existing `Promise.all` for the same reason as the line
            // above: it costs no extra latency on a call that is already
            // awaited.
            isFeatureEnabled('social.channels', session.user.id),
            // #2980 — «Вдъхновение». Same mechanism as the line above, and
            // the same reason: the sidebar item is rendered by a client hook
            // and there is no client-side flags hook by design. Note the PAGE
            // it links to is NOT under this layout — it is `/library`, a
            // non-tenant route by owner ruling — so this flag is resolved
            // here purely to decide whether the item is OFFERED. The page
            // gates itself on the same flag and answers 404, which is what
            // keeps a dark surface unreachable rather than merely unlinked.
            isFeatureEnabled('library.enabled', session.user.id),
            // P10.5 (#1201) — «Покани земеделец», a sidebar item for the same
            // reason as the two above: rendered by a client hook, no client
            // flags hook by design.
            isFeatureEnabled('social.referrals', session.user.id),
        ]);
    const plan = planRaw ?? undefined;

    return (
        <TenantProvider value={{
            tenantId: serverCtx.tenant.id,
            tenantSlug: serverCtx.tenant.slug,
            tenantName: serverCtx.tenant.name,
            currencySymbol: serverCtx.tenant.currencySymbol,
            role: serverCtx.role,
            plan,
            availableModules,
            promotionsAvailable,
            isPlatformTenant: isPlatformTenant(tenantSlug),
            googleIntegrationEnabled,
            channelsEnabled,
            libraryEnabled,
            referralsEnabled,
            permissions: serverCtx.permissions,
            appPermissions: serverCtx.appPermissions,
        }}>
            {children}
        </TenantProvider>
    );
}

