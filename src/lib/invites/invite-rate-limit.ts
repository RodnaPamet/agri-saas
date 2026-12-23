/**
 * One allowance of invite emails per PERSON, whatever they invite into.
 *
 * Every invite sends a mail from our domain to an address the inviter typed.
 * Bounding that per farm or per organization bounds nothing, because creating
 * another one is free, so the budget is keyed by who is asking and is shared by
 * the farm routes and the organization ones. The key names the person alone:
 * including the farm or the IP would hand the same person a fresh allowance for
 * changing either.
 */
import type { NextRequest, NextResponse } from 'next/server';

import { TENANT_INVITE_CREATE_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit, isRateLimitBypassed } from '@/lib/security/rate-limit-middleware';

/** A ready 429 when the inviter's allowance is spent, otherwise undefined. */
export async function enforceInviteLimit(
    req: NextRequest,
    inviterUserId: string,
): Promise<NextResponse | undefined> {
    if (isRateLimitBypassed()) return undefined;
    const { response } = await enforceRateLimit(req, {
        scope: 'invite-create',
        config: TENANT_INVITE_CREATE_LIMIT,
        bucket: `u:${inviterUserId}`,
    });
    return response;
}
