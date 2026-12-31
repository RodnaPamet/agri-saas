import prisma from '@/lib/prisma';
import { AppError } from './errors/types';
import { hasFeature, getRequiredPlan, FEATURE_LABELS, planModules, type FeatureKey } from './entitlements';
import { resolveEnabledModules } from '@/lib/modules';
import type { BillingPlan, ModuleKey } from '@prisma/client';

/**
 * Typed error thrown when a tenant's plan doesn't include a requested
 * feature. An `AppError`, because the route-layer error mapper answers with
 * the status and the code only for those: as a plain `Error` this was a 500 on
 * every route that asks for a plan.
 */
export class EntitlementError extends AppError {
    declare readonly code: 'PLAN_REQUIRED';
    declare readonly status: 403;
    readonly requiredPlan: BillingPlan;
    readonly feature: FeatureKey;

    constructor(args: {
        message: string;
        requiredPlan: BillingPlan;
        feature: FeatureKey;
    }) {
        super(args.message, 'PLAN_REQUIRED', 403);
        this.name = 'EntitlementError';
        this.requiredPlan = args.requiredPlan;
        this.feature = args.feature;
    }
}

// ─── Server-side tenant plan resolver ───

/**
 * Look up the current billing plan for a tenant.
 * Returns null if no billing account exists (billing not configured → ungated).
 * Returns the plan string if a billing account exists.
 */
export async function getTenantPlan(tenantId: string): Promise<BillingPlan | null> {
    const billingAccount = await prisma.billingAccount.findUnique({
        where: { tenantId },
        select: { plan: true },
    });
    return billingAccount?.plan ?? null;
}

/**
 * The modules AVAILABLE to a tenant for nav resolution =
 * (plan allows) ∩ (tenant enabled). Resolved server-side in the tenant
 * layout and threaded to the client via TenantProvider so the sidebar
 * can hide unavailable surfaces. One DB read for the settings row + the
 * plan lookup; a `null` plan (self-hosted) lets the tenant toggle be the
 * only gate.
 */
export async function getAvailableModulesForTenant(tenantId: string): Promise<ModuleKey[]> {
    const [plan, row] = await Promise.all([
        getTenantPlan(tenantId),
        prisma.tenantModuleSettings.findUnique({
            where: { tenantId },
            select: { enabledModules: true },
        }),
    ]);
    const allowed = new Set(planModules(plan));
    return resolveEnabledModules(row).filter((k) => allowed.has(k));
}

/**
 * Server-side entitlement check.
 * If no billing account exists (plan is null), feature is ungated.
 * Throws an EntitlementError if the tenant's plan doesn't include the feature.
 */
export async function requireFeature(tenantId: string, feature: FeatureKey): Promise<void> {
    const plan = await getTenantPlan(tenantId);
    // No billing configured → all features available
    if (!plan) return;
    if (!hasFeature(plan, feature)) {
        const requiredPlan = getRequiredPlan(feature);
        throw new EntitlementError({
            message: `Feature "${FEATURE_LABELS[feature]}" requires the ${requiredPlan} plan or higher. Current plan: ${plan}.`,
            requiredPlan,
            feature,
        });
    }
}

/**
 * List recent billing events for a tenant.
 * Server-side only — delegates the Prisma call away from route handlers.
 */
export async function listBillingEvents(tenantId: string, limit = 20) {
    return prisma.billingEvent.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        select: {
            id: true,
            type: true,
            stripeEventId: true,
            createdAt: true,
        },
    });
}
