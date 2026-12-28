'use client';

import { createContext, useContext, useCallback } from 'react';
import type { Role, ModuleKey } from '@prisma/client';
import type { PermissionSet } from '@/lib/permissions';

// ─── Tenant context ───

export interface TenantContextValue {
    tenantId: string;
    tenantSlug: string;
    tenantName: string;
    /** RQ3-OB-A — display currency for monetary surfaces (default €). */
    currencySymbol?: string;
    role: Role;
    plan?: string;
    /**
     * Modules AVAILABLE to the tenant (plan-allowed ∧ tenant-enabled),
     * resolved server-side in the tenant layout. The sidebar hides nav
     * items for unavailable modules. Absent on older providers ⇒ treat
     * as "all available" (degrade gracefully).
     */
    availableModules?: ModuleKey[];
    /**
     * #12 — whether the GLOBAL promotions catalogue has anything active. Data-driven,
     * not a module/permission flag: resolved server-side in the tenant layout so the
     * sidebar can hide the Promotions entry instead of linking every tenant to
     * an empty page. Absent ⇒ treat as "show" (degrade gracefully).
     */
    promotionsAvailable?: boolean;
    /**
     * #12 — is this the designated platform tenant (PLATFORM_TENANT_SLUG)?
     * Resolved server-side so the slug-comparison logic doesn't ship to the
     * client. Gates the support console's nav entries.
     *
     * Note the polarity is the OPPOSITE of its two neighbours above: absent ⇒
     * false, degrading CLOSED. For `availableModules` / `promotionsAvailable`
     * the worse failure is hiding a tenant's own feature, so they degrade open;
     * here the worse failure is showing a cross-tenant catalogue console to a
     * farm that should never see it.
     */
    isPlatformTenant?: boolean;
    /**
     * #2019 — is the `integrations.google` runtime flag on for this caller?
     *
     * Resolved server-side in the tenant layout because there is no
     * client-side flags hook, and a client surface that needs it otherwise
     * cannot ask. The two Drive-export buttons are the consumers; each ANDs it
     * with `permissions.canAdmin`, which is the other half of the server's
     * gate.
     *
     * It carries the FLAG, not the composite decision, so a surface that
     * someday has a different permission rule does not inherit this one's.
     *
     * Polarity matches `isPlatformTenant` rather than its two neighbours
     * above: absent ⇒ false, degrading CLOSED. The flag is default-OFF, so for
     * most tenants the export route answers 404 — and a button that 404s is
     * worse than an absent one.
     */
    googleIntegrationEnabled?: boolean;
    /**
     * P9.5 (#2939) — is the `social.channels` runtime flag on for this caller?
     *
     * Here for its neighbour's reason exactly: there is no client-side flags
     * hook, and adding one would be a second source of truth for a kill
     * switch (P5.3). `useNavSections()` is a client hook, so the «Канали»
     * sidebar item cannot ask the server itself.
     *
     * **It is a FLAG and not a module**, which makes it the first `visible:`
     * in that hook not derived from `availableModules`. Do NOT gate the item
     * on the EXCHANGE module just because it sits in the «Пазар» section:
     * P8.4's lesson is that a surface which depends on no module must not
     * inherit one's gate, and because that gate REDIRECTS, the symptom would
     * be "my channels vanished" rather than an error.
     *
     * Absent ⇒ false, degrading CLOSED, like `googleIntegrationEnabled` and
     * for the same reason: the flag is default-OFF, so for most tenants the
     * surface answers 404, and a nav item that leads to a 404 is worse than
     * an absent one.
     */
    channelsEnabled?: boolean;
    /** P10.5 — «Покани земеделец». Resolved server-side; see `channelsEnabled`. */
    referralsEnabled?: boolean;
    /** #2980 — «Вдъхновение». Resolved server-side; see `channelsEnabled`. */
    libraryEnabled?: boolean;
    permissions: {
        canRead: boolean;
        canWrite: boolean;
        canAdmin: boolean;
        canAudit: boolean;
        canExport: boolean;
    };
    appPermissions: PermissionSet;
}

const TenantContext = createContext<TenantContextValue | null>(null);

export function TenantProvider({
    value,
    children,
}: {
    value: TenantContextValue;
    children: React.ReactNode;
}) {
    return (
        <TenantContext.Provider value={value}>{children}</TenantContext.Provider>
    );
}

export function useTenantContext(): TenantContextValue {
    const ctx = useContext(TenantContext);
    if (!ctx) {
        throw new Error('useTenantContext must be used within a TenantProvider');
    }
    return ctx;
}

/**
 * Hook to retrieve granular app permissions for UI rendering logic.
 */
export function usePermissions(): PermissionSet {
    return useTenantContext().appPermissions;
}

/**
 * Build a tenant-scoped href: `/t/<slug>/<path>`
 */
export function useTenantHref() {
    const { tenantSlug } = useTenantContext();
    return useCallback(
        (path: string) => `/t/${tenantSlug}${path.startsWith('/') ? path : `/${path}`}`,
        [tenantSlug]
    );
}

/**
 * Build a tenant-scoped API URL: `/api/t/<slug>/<path>`
 */
export function useTenantApiUrl() {
    const { tenantSlug } = useTenantContext();
    return useCallback(
        (path: string) => `/api/t/${tenantSlug}${path.startsWith('/') ? path : `/${path}`}`,
        [tenantSlug]
    );
}

// ─── RQ3-OB-A — tenant-bound money formatter ─────────────────────────
//
// One symbol per tenant, one formatter per product. Components call
// `useMoneyFormatter()` instead of importing formatCompactCurrency
// with a hardcoded symbol — the hook closes over the tenant's
// configured currencySymbol (default €).

import { formatCompactCurrency, formatExactCurrency } from '@/lib/format-currency';
import { useAppLocale } from '@/lib/i18n/use-number-format';

/**
 * The tenant's configured display currency SYMBOL (default €).
 *
 * Exposed separately from `useMoneyFormatter` because that formatter is
 * COMPACT (€1.2M) — right for dashboard tiles, wrong for a financial table
 * where a farmer reconciles figures against invoices and needs the cents.
 */
export function useTenantCurrencySymbol(): string {
    return useTenantContext().currencySymbol ?? '€';
}

export function useMoneyFormatter(): (v: number | null | undefined) => string {
    const ctx = useTenantContext();
    const symbol = ctx.currencySymbol ?? '€';
    const locale = useAppLocale();
    return useCallback(
        (v: number | null | undefined) => formatCompactCurrency(v, symbol, locale),
        [symbol, locale],
    );
}

/**
 * The tenant-bound EXACT money formatter (€18,750 / «18 750 €») — use this on any
 * surface a farmer reconciles against an invoice, a lease or a grain
 * ticket. `useMoneyFormatter` above is compact and rounds; that is the
 * right answer for a dashboard tile and the wrong one here.
 *
 * Reaching for `useTenantCurrencySymbol()` and re-spelling the template
 * literal at the call site is how this expression came to exist twice —
 * prefer the hook.
 */
export function useExactMoneyFormatter(): (v: number | null | undefined) => string {
    const ctx = useTenantContext();
    const symbol = ctx.currencySymbol ?? '€';
    const locale = useAppLocale();
    return useCallback(
        (v: number | null | undefined) => formatExactCurrency(v, symbol, locale),
        [symbol, locale],
    );
}
