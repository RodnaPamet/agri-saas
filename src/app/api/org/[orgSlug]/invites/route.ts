/**
 * Epic D — org invite admin API.
 *
 *   POST /api/org/[orgSlug]/invites
 *     Create or refresh an invite. ORG_ADMIN-only via canManageMembers.
 *     Body: { email, role }. Returns { invite, url }.
 *
 *   GET /api/org/[orgSlug]/invites
 *     List pending invites (non-expired, non-revoked, non-accepted).
 *     ORG_ADMIN-only.
 */
import { NextRequest, NextResponse } from 'next/server';

import { getOrgCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { CreateOrgInviteInput } from '@/app-layer/schemas/organization.schemas';
import { listPendingOrgInvites } from '@/app-layer/usecases/org-invites';
import { forbidden } from '@/lib/errors/types';
import { issueOrgInvite } from '../_lib/issue-invite';

interface RouteContext {
    params: Promise<{ orgSlug: string }>;
}

export const POST = withApiErrorHandling(
    withValidatedBody(
        CreateOrgInviteInput,
        async (req: NextRequest, routeCtx: RouteContext, body) => {
            const ctx = await getOrgCtx((await routeCtx.params), req);
            if (!ctx.permissions.canManageMembers) {
                throw forbidden(
                    'You do not have permission to invite members to this organization',
                );
            }
            return issueOrgInvite(req, ctx, { email: body.email, role: body.role });
        },
    ),
);

export const GET = withApiErrorHandling(
    async (req: NextRequest, routeCtx: RouteContext) => {
        const ctx = await getOrgCtx((await routeCtx.params), req);
        if (!ctx.permissions.canManageMembers) {
            throw forbidden(
                'You do not have permission to view invites for this organization',
            );
        }
        const rows = await listPendingOrgInvites(ctx);
        return NextResponse.json({
            invites: rows.map((r) => ({
                id: r.id,
                email: r.email,
                role: r.role,
                expiresAt: r.expiresAt.toISOString(),
                createdAt: r.createdAt.toISOString(),
                invitedBy: r.invitedBy
                    ? { id: r.invitedBy.id, name: r.invitedBy.name, email: r.invitedBy.email }
                    : null,
                // #3490. The six-field DTO above dropped every state the list
                // had learned: a REFUSED invite reached this endpoint looking
                // like a pending one, and #1769's delivery outcome did not
                // reach it at all. The web members page reads the usecase
                // directly, so widening the screen alone would have left this
                // endpoint — the one a second client reads — still unable to
                // say why an invite will never be accepted.
                status: r.status,
                refusedAt: r.refusedAt ? r.refusedAt.toISOString() : null,
                refusedReason: r.refusedReason,
                inviteDelivery: r.inviteDelivery,
                inviteDeliveryAt: r.inviteDeliveryAt ? r.inviteDeliveryAt.toISOString() : null,
            })),
        });
    },
);
