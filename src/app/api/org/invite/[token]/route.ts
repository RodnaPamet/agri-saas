/**
 * Epic D — /api/org/invite/[token]
 *
 *   GET  — preview an invite (sign-in optional; returns preview or 410).
 *   POST — redeem an invite (must be signed in).
 *
 * Anti-enumeration: GET collapses every "not redeemable" state
 * (expired / revoked / accepted / not-found) into the same 410
 * response so callers can't distinguish.
 *
 * Rate limited: 10/min per invitation, 300/min per address, same shape as
 * the tenant-invite redemption endpoint.
 */
import { NextRequest, NextResponse } from 'next/server';
import { accountEmailOf } from '@/lib/auth/account-email';
import { authRefusingSuspended, authWithSuspension } from '@/lib/auth/session-gate';
import {
    previewOrgInviteByToken,
    redeemOrgInvite,
} from '@/app-layer/usecases/org-invites';
import { withApiErrorHandling } from '@/lib/errors/api';
import { limitInviteStep } from '@/lib/invites/redeem-limit';
import { unauthorized } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

export const GET = withApiErrorHandling(
    async (req: NextRequest, routeArgs: { params: Promise<{ token: string }> }) => {
        const { token } = await routeArgs.params;
        const limited = await limitInviteStep(req, 'org-invite-redeem', token);
        if (limited) return limited;

        // Preview — proceeds for a suspended account, for the reason given on
        // the tenant invite route next door (#1652).
        const { session } = await authWithSuspension();
        const sessionEmail = session?.user?.id ? await accountEmailOf(session.user) : null;

        const preview = await previewOrgInviteByToken(token, sessionEmail);
        if (!preview) {
            return NextResponse.json(
                { error: { code: 'GONE', message: 'Invite is not valid or has expired.' } },
                { status: 410 },
            );
        }

        return jsonResponse({
            organizationName: preview.organizationName,
            organizationSlug: preview.organizationSlug,
            role: preview.role,
            expiresAt: preview.expiresAt.toISOString(),
            matchesSession: preview.matchesSession,
        });
    },
);

export const POST = withApiErrorHandling(
    async (req: NextRequest, routeArgs: { params: Promise<{ token: string }> }) => {
        // Read BEFORE the gate — see the tenant half for why.
        const { token } = await routeArgs.params;
        const limited = await limitInviteStep(req, 'org-invite-redeem', token);
        if (limited) return limited;


        // Refused for a suspended account (owner ruling, #1652) — the
        // organisation half of the same hole, recorded the same way (#1656).
        const session = await authRefusingSuspended({
            attempted: 'INVITE_ACCEPTANCE',
            surface: 'ORG',
            token,
        });
        // The phone's session carries no address; its own row does.
        const userEmail = session?.user?.id ? await accountEmailOf(session.user) : null;
        if (!session?.user?.id || !userEmail) {
            throw unauthorized('You must be signed in to accept an invite.');
        }

        const result = await redeemOrgInvite({
            token,
            userId: session.user.id,
            userEmail,
            requestId: req.headers.get('x-request-id') ?? undefined,
        });

        return jsonResponse({
            organizationId: result.organizationId,
            slug: result.organizationSlug,
            role: result.role,
            provisioned: result.provision
                ? {
                      created: result.provision.created,
                      skipped: result.provision.skipped,
                      totalConsidered: result.provision.totalConsidered,
                  }
                : null,
        });
    },
);
