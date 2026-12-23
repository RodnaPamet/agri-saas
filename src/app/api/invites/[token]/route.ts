/**
 * /api/invites/:token
 *
 * GET  — preview an invite (sign-in gated, any tenant; returns preview or null).
 * POST — redeem an invite (sign-in gated, any tenant).
 *
 * These routes are intentionally excluded from the tenant-permission
 * coverage guardrail (see EXCLUDED_ROUTES in api-permission-coverage.test.ts)
 * because there is no tenant-scope in scope at preview/redeem time — the
 * user is not yet a member of the target tenant.
 *
 * Rate limited: 10/min per invitation, 300/min per address.
 */
import { NextRequest, NextResponse } from 'next/server';
import { accountEmailOf } from '@/lib/auth/account-email';
import { authRefusingSuspended, authWithSuspension } from '@/lib/auth/session-gate';
import { previewInviteByToken, redeemInvite } from '@/app-layer/usecases/tenant-invites';
import { withApiErrorHandling } from '@/lib/errors/api';
import { limitInviteStep } from '@/lib/invites/redeem-limit';
import { unauthorized } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

export const GET = withApiErrorHandling(
    async (req: NextRequest, routeArgs: { params: Promise<{ token: string }> }) => {
        const { token } = await routeArgs.params;
        const limited = await limitInviteStep(req, 'invite-redeem', token);
        if (limited) return limited;

        // The PREVIEW proceeds for a suspended account, deliberately. The
        // owner's #1652 ruling was about ACCEPTANCE; this is a read of an
        // invite the person was sent, it is already enumeration-safe, and
        // hiding it would conceal what they are being told about rather than
        // stop them acting on it. The POST below is where the refusal is.
        const { session } = await authWithSuspension();
        const sessionEmail = session?.user?.id ? await accountEmailOf(session.user) : null;

        const preview = await previewInviteByToken(token, sessionEmail);
        if (!preview) {
            // Return 410 Gone for expired/revoked/accepted; 404 for not-found.
            // We don't distinguish to avoid exposing token existence.
            return NextResponse.json(
                { error: { code: 'GONE', message: 'Invite is not valid or has expired.' } },
                { status: 410 },
            );
        }

        return jsonResponse({
            tenantName: preview.tenantName,
            tenantSlug: preview.tenantSlug,
            role: preview.role,
            expiresAt: preview.expiresAt.toISOString(),
            matchesSession: preview.matchesSession,
        });
    },
);

export const POST = withApiErrorHandling(
    async (req: NextRequest, routeArgs: { params: Promise<{ token: string }> }) => {
        // Read BEFORE the gate, because the gate records what was refused
        // (#1656) and the invite is how the refusal is identified. Reading
        // route params has no side effect, so the order is free.
        const { token } = await routeArgs.params;
        const limited = await limitInviteStep(req, 'invite-redeem', token);
        if (limited) return limited;


        // Refused for a suspended account (owner ruling, #1652): a moderator
        // suspends somebody and that account could otherwise JOIN A SECOND FARM
        // and carry on there under a fresh membership. The invite is left
        // PENDING rather than consumed, so it still works after a lift.
        //
        // The refusal is RECORDED in the moderation chain (#1656, owner ruling:
        // platform admins only). Nothing is sent to the inviter — see
        // `recordSuspendedRefusal` for why that is the ruling rather than a
        // gap, and note the record is the only durable trace: this invite's
        // token is consumed or deleted later, and a refusal leaves nothing else.
        const session = await authRefusingSuspended({
            attempted: 'INVITE_ACCEPTANCE',
            surface: 'TENANT',
            token,
        });
        // The phone's session carries no address; its own row does.
        const userEmail = session?.user?.id ? await accountEmailOf(session.user) : null;
        if (!session?.user?.id || !userEmail) {
            throw unauthorized('You must be signed in to accept an invite.');
        }

        const result = await redeemInvite({
            token,
            userId: session.user.id,
            userEmail,
        });

        return jsonResponse({
            tenantId: result.tenantId,
            slug: result.slug,
            role: result.role,
        });
    },
);
