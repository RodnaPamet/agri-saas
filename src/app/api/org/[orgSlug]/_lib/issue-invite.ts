/**
 * The one way an ORG_ADMIN brings a person into the organization: issue an
 * email-bound invite and mail the link.
 *
 * Shared by `POST /invites` and `POST /members`, so the two cannot come to
 * disagree about what adding somebody means. Nothing here creates a `User` or
 * a membership: `redeemOrgInvite` does, once the owner of the address accepts.
 */
import { NextRequest, NextResponse } from 'next/server';
import type { OrgRole } from '@prisma/client';

import type { OrgContext } from '@/app-layer/types';
import { createOrgInviteToken } from '@/app-layer/usecases/org-invites';
import { inviterLocale } from '@/lib/email/inviter-locale';
import { sendInviteEmail } from '@/lib/email/invite-email';
import { enforceInviteLimit } from '@/lib/invites/invite-rate-limit';
import { resolvePublicOrigin } from '@/lib/http/request-origin';

const ORG_ROLE_LABEL: Record<OrgRole, string> = {
    ORG_ADMIN: 'Org admin',
    ORG_READER: 'Org reader',
};

export async function issueOrgInvite(
    req: NextRequest,
    ctx: OrgContext,
    input: { email: string; role: OrgRole },
): Promise<NextResponse> {
    const limited = await enforceInviteLimit(req, ctx.userId);
    if (limited) return limited;

    const result = await createOrgInviteToken(ctx, input);

    // Email the acceptance link to the recipient. Best-effort: the invite is
    // already committed, so a mailer failure never fails creation — the `url`
    // below is the copy-paste fallback and `emailSent` tells the admin whether
    // it went out.
    const { sent } = await sendInviteEmail({
        // #1769: lets a bounce mark THIS invite undeliverable.
        inviteId: result.invite.id,
        // The INVITER's language (#722). An invitee has no `User` row, so this
        // email has no recipient locale to read and must pick a proxy; the
        // inviter's is right for the common case — a Bulgarian farm inviting
        // Bulgarian staff — and no worse than English in the uncommon one.
        locale: await inviterLocale(ctx.userId),
        to: result.invite.email,
        acceptUrl: resolvePublicOrigin(req) + result.url,
        kind: 'organization',
        spaceName: ctx.orgSlug,
        roleLabel: ORG_ROLE_LABEL[input.role],
        expiresAt: result.invite.expiresAt,
    });

    return NextResponse.json(
        {
            invite: {
                id: result.invite.id,
                email: result.invite.email,
                role: result.invite.role,
                expiresAt: result.invite.expiresAt.toISOString(),
                createdAt: result.invite.createdAt.toISOString(),
            },
            url: result.url,
            emailSent: sent,
        },
        { status: 201 },
    );
}
