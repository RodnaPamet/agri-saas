import type { NextRequest, NextResponse } from 'next/server';
import { INVITE_REDEEM_LIMIT, JOIN_STEP_ADDRESS_LIMIT } from '@/lib/security/rate-limit';
import { limitPresentedSecret } from '@/lib/security/shared-address-limit';

/**
 * The limit on opening or accepting an invitation, one rule for both kinds.
 * Per invitation, with a ceiling on the address: a village accepting its
 * invitations shares a mobile operator's address (#3869).
 */
export function limitInviteStep(
    req: NextRequest,
    kind: 'invite-redeem' | 'org-invite-redeem',
    token: string,
): Promise<NextResponse | null> {
    return limitPresentedSecret(req, {
        scope: kind,
        secret: token,
        perSecret: INVITE_REDEEM_LIMIT,
        perAddress: JOIN_STEP_ADDRESS_LIMIT,
    });
}
