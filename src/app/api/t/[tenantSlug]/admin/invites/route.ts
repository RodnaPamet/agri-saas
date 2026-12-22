/**
 * /api/t/:slug/admin/invites
 *
 * GET  — list pending invites for the tenant.
 * POST — create a new invite token (rate-limited: 20/hr per tenant).
 *
 * Both handlers require admin.members permission.
 */
import { NextRequest } from 'next/server';
import { inviterLocale } from '@/lib/email/inviter-locale';
import { requirePermission } from '@/lib/security/permission-middleware';
import { createInviteToken, listPendingInvites } from '@/app-layer/usecases/tenant-invites';
import { withApiErrorHandling } from '@/lib/errors/api';
import { enforceInviteLimit } from '@/lib/invites/invite-rate-limit';
import { jsonResponse } from '@/lib/api-response';
import { resolvePublicOrigin } from '@/lib/http/request-origin';
import { sendInviteEmail } from '@/lib/email/invite-email';
import { CreateAdminInviteSchema } from '@/lib/schemas';


const TENANT_ROLE_LABEL: Record<string, string> = {
    OWNER: 'Owner',
    ADMIN: 'Admin',
    EDITOR: 'Editor',
    AUDITOR: 'Auditor',
    READER: 'Reader',
    MECHANISATOR: 'Mechanisator',
};

export const GET = withApiErrorHandling(
    requirePermission('admin.members', async (_req: NextRequest, _routeArgs, ctx) => {
        const invites = await listPendingInvites(ctx);
        return jsonResponse(invites);
    }),
);

export const POST = withApiErrorHandling(
    requirePermission('admin.members', async (req: NextRequest, _routeArgs, ctx) => {
        // 20/hr per PERSON, shared with every other route that sends an invite.
        const limited = await enforceInviteLimit(req, ctx.userId);
        if (limited) return limited;

        const body = await req.json();
        const input = CreateAdminInviteSchema.parse(body);
        const result = await createInviteToken(ctx, input);

        // Email the acceptance link to the recipient. Best-effort: the
        // invite is already committed, so a mailer failure never fails
        // creation — `url` is the copy-paste fallback and `emailSent`
        // tells the admin whether it went out.
        const { sent } = await sendInviteEmail({
            // #1769: lets a bounce mark THIS invite undeliverable.
            inviteId: result.invite.id,
            // The INVITER's language (#722). An invitee has no `User` row, so
            // this email has no recipient locale to read and must pick a
            // proxy; the inviter's is right for the common case — a Bulgarian
            // farm inviting Bulgarian staff — and no worse than English in the
            // uncommon one.
            locale: await inviterLocale(ctx.userId),
            to: result.invite.email,
            acceptUrl: resolvePublicOrigin(req) + result.url,
            kind: 'workspace',
            spaceName: ctx.tenantSlug ?? 'your workspace',
            roleLabel: TENANT_ROLE_LABEL[input.role] ?? input.role,
            expiresAt: result.invite.expiresAt,
        });

        return jsonResponse(
            { invite: result.invite, url: result.url, emailSent: sent },
            { status: 201 },
        );
    }),
);
