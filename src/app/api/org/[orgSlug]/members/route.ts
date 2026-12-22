/**
 * Epic O-2 — organization members.
 *
 *   POST /api/org/[orgSlug]/members
 *     INVITE an ORG_ADMIN or ORG_READER by email — the same act as
 *     `POST /invites`, kept for callers that use this path. It writes no
 *     membership: the person joins when they accept, and an ORG_ADMIN's
 *     AUDITOR fan-out happens then too.
 *
 *   PUT /api/org/[orgSlug]/members
 *     change an existing member's role atomically. READER→ADMIN
 *     triggers tenant fan-out, ADMIN→READER triggers fan-in of only
 *     the org-tagged auto-provisioned rows. Same-role transitions
 *     are a no-op. Last-ORG_ADMIN guard refuses to demote the only
 *     remaining admin.
 *
 *   DELETE /api/org/[orgSlug]/members?userId=...
 *     remove a member. ORG_ADMIN remove triggers fan-in of the
 *     auto-provisioned AUDITOR memberships (only those tagged with
 *     this org's id; manual memberships are preserved). Last-
 *     ORG_ADMIN guard refuses to orphan the org.
 *
 * All three gated by `canManageMembers` (ORG_ADMIN only).
 */
import { NextRequest, NextResponse } from 'next/server';

import { getOrgCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import {
    AddOrgMemberInput,
    ChangeOrgMemberRoleInput,
} from '@/app-layer/schemas/organization.schemas';
import {
    changeOrgMemberRole,
    removeOrgMember,
} from '@/app-layer/usecases/org-members';
import { badRequest, forbidden } from '@/lib/errors/types';
import { issueOrgInvite } from '../_lib/issue-invite';

interface RouteContext {
    params: Promise<{ orgSlug: string }>;
}

export const POST = withApiErrorHandling(
    withValidatedBody(
        AddOrgMemberInput,
        async (req: NextRequest, routeCtx: RouteContext, body) => {
            const ctx = await getOrgCtx((await routeCtx.params), req);
            if (!ctx.permissions.canManageMembers) {
                throw forbidden('You do not have permission to manage members of this organization');
            }

            return issueOrgInvite(req, ctx, { email: body.userEmail, role: body.role });
        },
    ),
);

export const PUT = withApiErrorHandling(
    withValidatedBody(
        ChangeOrgMemberRoleInput,
        async (req: NextRequest, routeCtx: RouteContext, body) => {
            const ctx = await getOrgCtx((await routeCtx.params), req);
            if (!ctx.permissions.canManageMembers) {
                throw forbidden('You do not have permission to manage members of this organization');
            }

            const result = await changeOrgMemberRole(ctx, {
                userId: body.userId,
                role: body.role,
            });

            return NextResponse.json({
                membership: result.membership,
                transition: result.transition,
                provisioned: result.provision
                    ? {
                          created: result.provision.created,
                          skipped: result.provision.skipped,
                          totalConsidered: result.provision.totalConsidered,
                      }
                    : null,
                deprovisioned: result.deprovision
                    ? {
                          deleted: result.deprovision.deleted,
                          tenantIds: result.deprovision.tenantIds,
                      }
                    : null,
            });
        },
    ),
);

export const DELETE = withApiErrorHandling(
    async (req: NextRequest, routeCtx: RouteContext) => {
        const ctx = await getOrgCtx((await routeCtx.params), req);
        if (!ctx.permissions.canManageMembers) {
            throw forbidden('You do not have permission to manage members of this organization');
        }

        const userId = req.nextUrl.searchParams.get('userId');
        if (!userId) {
            throw badRequest('Missing userId query parameter');
        }

        const result = await removeOrgMember(ctx, { userId });

        return NextResponse.json({
            deleted: true,
            wasOrgAdmin: result.wasOrgAdmin,
            deprovisioned: result.deprovision
                ? {
                      deleted: result.deprovision.deleted,
                      tenantIds: result.deprovision.tenantIds,
                  }
                : null,
        });
    },
);
