/**
 * Epic O-2 — organization detail.
 *
 * GET /api/org/[orgSlug]
 *
 * Returns metadata + tenant count + member count for the org. The tenant count
 * is the length of the list `GET /tenants` gives the same person. Caller
 * must be a member (any role) — `getOrgCtx` enforces.
 *
 * The user's role + permission flags are returned alongside so the
 * client can render the correct navigation without re-deriving.
 */
import { NextRequest, NextResponse } from 'next/server';

import { gateVerdictOf, withoutHeldFarms } from '@/lib/auth/entra-gate';
import prisma from '@/lib/prisma';
import { getOrgCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';

interface RouteContext {
    params: Promise<{ orgSlug: string }>;
}

export const GET = withApiErrorHandling(
    async (req: NextRequest, routeCtx: RouteContext) => {
        const ctx = await getOrgCtx((await routeCtx.params), req);

        // Counts are fast against the indexed columns
        // (Tenant.organizationId, OrgMembership.organizationId).
        const [farms, memberCount] = await Promise.all([
            prisma.tenant.findMany({
                where: { organizationId: ctx.organizationId, deletedAt: null },
                select: { id: true, memberships: gateVerdictOf(ctx.userId) },
            }),
            prisma.orgMembership.count({
                where: { organizationId: ctx.organizationId },
            }),
        ]);

        const org = await prisma.organization.findUnique({
            where: { id: ctx.organizationId },
            select: { id: true, slug: true, name: true, createdAt: true, updatedAt: true },
        });

        return NextResponse.json({
            organization: org,
            counts: {
                tenants: (await withoutHeldFarms(farms)).length,
                members: memberCount,
            },
            role: ctx.orgRole,
            permissions: ctx.permissions,
        });
    },
);
