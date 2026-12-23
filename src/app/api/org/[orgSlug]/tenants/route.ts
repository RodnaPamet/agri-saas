/**
 * Epic O-2 — tenants under an organization.
 *
 *   POST /api/org/[orgSlug]/tenants
 *     create a new tenant inside the org. Caller must be ORG_ADMIN
 *     (canManageTenants), and `social.farm-registration` must be on for
 *     them (404 otherwise). Creator becomes OWNER of the new tenant.
 *     `provisionAllOrgAdminsToTenant` fans AUDITOR rows to the OTHER
 *     ORG_ADMINs (the creator already has OWNER, which the
 *     unique constraint preserves).
 *
 *   GET /api/org/[orgSlug]/tenants
 *     list every tenant under the org. Any org member can read.
 */
import { NextRequest, NextResponse } from 'next/server';

import { gateVerdictOf, withoutHeldFarms } from '@/lib/auth/entra-gate';
import prisma from '@/lib/prisma';
import { getOrgCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { CreateOrgTenantInput } from '@/app-layer/schemas/organization.schemas';
import { createTenantUnderOrg } from '@/app-layer/usecases/org-tenants';
import { forbidden } from '@/lib/errors/types';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { FARM_CREATE_LIMIT } from '@/lib/security/rate-limit';

interface RouteContext {
    params: Promise<{ orgSlug: string }>;
}

export const POST = withApiErrorHandling(
    withValidatedBody(
        CreateOrgTenantInput,
        async (req: NextRequest, routeCtx: RouteContext, body) => {
            const ctx = await getOrgCtx((await routeCtx.params), req);
            if (!ctx.permissions.canManageTenants) {
                throw forbidden('You do not have permission to create tenants in this organization');
            }

            // A farm is a farm whichever door it is created through, so this
            // follows the same switch as `POST /api/me/farms`. Without it,
            // closing registration would leave this one open. After the
            // permission check, so a non-admin still learns nothing new.
            await assertFeatureEnabled('social.farm-registration', ctx.userId);

            const result = await createTenantUnderOrg(ctx, {
                name: body.name,
                slug: body.slug,
            });

            return NextResponse.json(
                {
                    tenant: result.tenant,
                    provisionedAdmins: result.provisionedAdmins,
                },
                { status: 201 },
            );
        },
    ),
    // One allowance with `POST /api/me/farms`: both create a farm.
    { rateLimit: { config: FARM_CREATE_LIMIT, scope: 'farm-create' } },
);

export const GET = withApiErrorHandling(
    async (req: NextRequest, routeCtx: RouteContext) => {
        const ctx = await getOrgCtx((await routeCtx.params), req);

        const tenants = await prisma.tenant.findMany({
            // Exclude soft-deleted (org-removed) tenants.
            where: { organizationId: ctx.organizationId, deletedAt: null },
            select: {
                id: true,
                slug: true,
                name: true,
                industry: true,
                createdAt: true,
                memberships: gateVerdictOf(ctx.userId),
            },
            orderBy: { createdAt: 'asc' },
        });

        return NextResponse.json({ tenants: await withoutHeldFarms(tenants) });
    },
);
