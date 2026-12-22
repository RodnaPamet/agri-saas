/**
 * A session opened by a farm's own identity provider, for as long as it lives.
 *
 * `ssoAuthenticationBlocker` lets such a provider authenticate a person only
 * while that farm is everything they reach. Asked at the sign-in alone, the
 * answer goes stale: the person joins a second farm, and the session the first
 * farm's provider opened now carries both. So `UserSession.ssoTenantId` records
 * the origin, and the two places a session is honoured ask again:
 * `verifyAndTouchSession` (every cookie and bearer request, and open streams)
 * and `rotateRefreshToken`.
 *
 * For the same reason such a session may not create a way in that outlives it:
 * see {@link assertNotSsoSession}.
 */
import prisma from '@/lib/prisma';
import { codedForbidden } from '@/lib/errors/types';
import { logger } from '@/lib/observability/logger';
import { ssoAuthenticationBlocker } from '@/lib/auth/tenant-reach';

export interface SessionOrigin {
    id: string;
    userId: string;
    ssoTenantId: string | null;
}

/**
 * Ends the session, and returns true, when its farm's provider may no longer
 * authenticate this person. THROWS when that cannot be read, so each caller
 * applies its own rule for an unknown answer.
 */
export async function endedAsOutOfReach(session: SessionOrigin): Promise<boolean> {
    if (!session.ssoTenantId) return false;
    const blocker = await ssoAuthenticationBlocker(session.userId, session.ssoTenantId);
    if (!blocker) return false;
    try {
        await prisma.userSession.updateMany({
            where: { id: session.id, revokedAt: null },
            data: { revokedAt: new Date(), revokedReason: `policy:sso-${blocker}` },
        });
    } catch (err) {
        // The refusal stands either way, and the next use asks again.
        logger.warn('sso-session-origin: could not stamp the revocation', {
            component: 'auth',
            error: err instanceof Error ? err.message : String(err),
        });
    }
    return true;
}

/**
 * Refuses an act that would leave a personal way in behind: adding a passkey
 * or changing the password. The provider's owner decides who such a session is,
 * and a passkey signs a person in to every farm, for good.
 */
export async function assertNotSsoSession(sessionId: string | null | undefined): Promise<void> {
    if (!sessionId) return;
    const row = await prisma.userSession.findUnique({
        where: { sessionId },
        select: { ssoTenantId: true },
    });
    if (row?.ssoTenantId) {
        throw codedForbidden(
            'SSO_SESSION_NOT_ALLOWED',
            'Sign in with your own method, not through the farm single sign-on, to do this.',
        );
    }
}
