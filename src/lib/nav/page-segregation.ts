/**
 * Smart-nav — page/subpage segregation source of truth (ported from IC RQ4-1).
 *
 * Every tenant-scoped route is classified as either:
 *
 *   - MAIN     — a top-level sidebar destination. NO back affordance.
 *   - SUBPAGE  — every other route. Eligible for a back affordance.
 *
 * Routes are stored without the /t/[tenantSlug] prefix — written as the
 * user sees them in the address bar (e.g. /locations,
 * /locations/[locationId]). Dynamic segments use the Next.js [param]
 * form verbatim so normalizePathname can map a runtime path back to its
 * pattern (/t/acme/locations/l1 → /locations/[locationId]).
 */

export type RouteClass = 'main' | 'subpage' | 'unknown';

/**
 * Subpages that intentionally DO NOT render <BackAffordance>:
 *   - redirect shims (the .../new create paths) — no UI to attach to;
 *   - auth / onboarding flow pages — a back link would let the user
 *     bypass a required gating step;
 *   - print views — chrome-less by design.
 */
export const BACK_AFFORDANCE_EXEMPT_SUBPAGES: readonly string[] = [
    '/assets/new',          // redirect shim
    '/auth/mfa',            // auth flow — back would bypass MFA challenge
    '/issues/[issueId]',    // legacy redirect → /farm-tasks/[taskId]
    '/issues/dashboard',    // legacy redirect
    '/issues/new',          // legacy redirect
    '/onboarding',          // forced flow — back would skip a required step
    '/security/mfa',        // self-service security flow
] as const;

/**
 * Top-level sidebar destinations. Reached from the primary navigation;
 * they have no parent within the tenant scope, so no back affordance.
 * The Grain module links straight to its sub-routes (there is no /grain
 * index), so those count as top-level destinations too — ALL SIX of
 * them — with `/grain/payroll` the exception, since it became a REDIRECT
 * to `/grain/costs?category=PAYROLL` when payroll turned into a category
 * rather than a surface. `/grain/payroll` and `/grain/calculator` were
 * each once added to the sidebar without landing here, which left
 * `classifyRoute` answering `'unknown'` for a route the sidebar linked to
 * directly. That is now
 * held by `tests/guards/grain-surface-nav-registration.test.ts`, which
 * derives the expected set from `GrainSectionNav`'s own SECTIONS rather
 * than from anyone remembering to update this list.
 */
export const MAIN_PAGES: readonly string[] = [
    '/admin',
    '/assets',
    '/calendar',
    '/dashboard',
    '/documents',
    '/evidence',
    '/farm-tasks',
    '/grain/bins',
    '/grain/calculator',
    '/grain/contracts',
    '/grain/costs',
    '/grain/yield',
    '/inventory',
    '/issues',
    '/journal',
    '/knowledge',
    '/locations',
    '/notifications',
    '/planning',
] as const;

/**
 * Every other tenant-scoped route. Dynamic segments are written as
 * [param] and matched by normalizePathname before lookup.
 */
export const SUBPAGES: readonly string[] = [
    // Access reviews

    // Admin subpages
    '/admin/api-keys',
    '/admin/audit-log',
    '/admin/billing',
    '/admin/entra',
    '/admin/integrations',
    '/admin/integrations/sharepoint-health',
    '/admin/ledger-integrity',
    '/admin/members',
    '/admin/modules',
    '/admin/notifications',
    '/admin/rbac',
    '/admin/roles',
    '/admin/scim',
    '/admin/security',
    '/admin/sso',

    // Assets
    '/assets/[id]',
    '/assets/new',

    // Auth (in-app)
    '/auth/mfa',

    // Field operator view
    '/field/[taskId]',


    // Issues (legacy → tasks)
    '/issues/[issueId]',
    '/issues/dashboard',
    '/issues/new',

    // Inventory — the read-only trace evidence view (A3), opened from a lot.
    '/inventory/lots/[lotId]/trace',

    // Journal
    '/journal/[id]',

    // Knowledge
    '/knowledge/[id]',

    // Locations
    '/locations/[locationId]',

    // A table into stock, expenses and fields: opened from each of the three.
    '/tables',

    // Onboarding
    '/onboarding',

    // Planning
    '/planning/[cropPlanId]',
    '/planning/seasons',

    // Processes



    // Security (self-service)
    '/security/mfa',

    // Farm tasks (the single task detail — reached from /farm-tasks)
    '/farm-tasks/[taskId]',
] as const;

/**
 * Normalise a runtime pathname (with the tenant prefix and concrete
 * dynamic-segment values) to the canonical form used in MAIN_PAGES /
 * SUBPAGES.
 *
 *   /t/acme/locations/l1  →  /locations/[locationId]
 *   /t/acme/dashboard     →  /dashboard
 *
 * Returns the matched pattern, or null if the path doesn't fit the
 * tenant-scoped shape / isn't a known route.
 */
export function normalizePathname(pathname: string): string | null {
    const stripped = pathname.replace(/^\/t\/[^/]+/, '');
    if (!stripped.startsWith('/')) return null;

    // Longest (most-segmented) patterns first so a nested route wins over
    // a shorter prefix match.
    const sorted = [...MAIN_PAGES, ...SUBPAGES].sort(
        (a, b) => b.split('/').length - a.split('/').length,
    );

    for (const pattern of sorted) {
        if (matchesPattern(stripped, pattern)) return pattern;
    }
    return null;
}

function matchesPattern(pathname: string, pattern: string): boolean {
    const pathSegs = pathname.split('/').filter(Boolean);
    const patternSegs = pattern.split('/').filter(Boolean);
    if (pathSegs.length !== patternSegs.length) return false;
    for (let i = 0; i < patternSegs.length; i++) {
        const p = patternSegs[i];
        if (p.startsWith('[') && p.endsWith(']')) continue;
        if (p !== pathSegs[i]) return false;
    }
    return true;
}

/**
 * Classify a runtime pathname:
 *   - 'main'    — the route is in MAIN_PAGES (no back affordance)
 *   - 'subpage' — the route is in SUBPAGES
 *   - 'unknown' — outside the tenant scope or not classified
 */
export function classifyRoute(pathname: string): RouteClass {
    const normalized = normalizePathname(pathname);
    if (!normalized) return 'unknown';
    if ((MAIN_PAGES as readonly string[]).includes(normalized)) return 'main';
    if ((SUBPAGES as readonly string[]).includes(normalized)) return 'subpage';
    return 'unknown';
}
