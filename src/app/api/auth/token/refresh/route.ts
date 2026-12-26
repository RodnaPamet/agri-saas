/**
 * POST /api/auth/token/refresh — spend a refresh token, get a new pair.
 *
 * Unauthenticated BY CONSTRUCTION: the refresh token is the credential, which
 * is why it is limited under that token (hashed) with a ceiling on the address,
 * and never locked out by address: every phone in use renews about once in 15
 * minutes, and thousands of them share a mobile operator's address (#3869).
 *
 * FAILS CLOSED, unlike per-request verification. `rotateRefreshToken` checks
 * the underlying session live and refuses if it is revoked or expired. That is
 * the moment the revocation window closes for a native client, and it is why
 * refresh can be strict without risking the fleet-wide sign-out that failing
 * closed on every request would cause during a database blip.
 *
 * Every failure returns the SAME shape. A caller must not be able to tell
 * "unknown token" from "revoked" from "replayed" — the first would be an
 * enumeration oracle and the last would tell a thief their replay was noticed.
 */
import { NextRequest, NextResponse } from 'next/server';
import { encode } from 'next-auth/jwt';
import { withApiErrorHandling } from '@/lib/errors/api';
import { TOKEN_REFRESH_ADDRESS_LIMIT, TOKEN_REFRESH_LIMIT } from '@/lib/security/rate-limit';
import { limitPresentedSecret } from '@/lib/security/shared-address-limit';
import { env } from '@/env';
import { prisma } from '@/lib/prisma';
import { logger } from '@/lib/observability/logger';
import {
    ACCESS_TOKEN_TTL_SECONDS,
    rotateRefreshToken,
} from '@/lib/auth/native/refresh-tokens';

export const runtime = 'nodejs';

/** One shape for every failure — see the docblock. */
function refused(): NextResponse {
    return NextResponse.json({ error: 'invalid_grant' }, { status: 401 });
}

async function handleRefresh(req: NextRequest): Promise<NextResponse> {
    const body: unknown = await req.json().catch(() => null);
    const refreshToken =
        typeof body === 'object' && body !== null && 'refreshToken' in body
            ? (body as { refreshToken: unknown }).refreshToken
            : undefined;

    const limited = await limitPresentedSecret(req, {
        scope: 'native-token-refresh',
        secret: typeof refreshToken === 'string' ? refreshToken : null,
        perSecret: TOKEN_REFRESH_LIMIT,
        perAddress: TOKEN_REFRESH_ADDRESS_LIMIT,
    });
    if (limited) return limited;

    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        return refused();
    }

    const rotated = await rotateRefreshToken(refreshToken);
    if (!rotated.ok) {
        // Replay is logged at WARN because it is theft evidence, not traffic.
        // The CALLER still learns nothing — same status, same body.
        if (rotated.reason === 'replayed') {
            logger.warn('native-auth.refresh_replay_refused', {
                component: 'native-auth',
            });
        }
        return refused();
    }

    // Rebuild the access token from the session's CURRENT claims rather than
    // from anything the client sent. A refresh must not be a way to keep stale
    // authority alive: if the user's role or memberships changed, or the tenant
    // was deleted, the new access token has to reflect that.
    const sessionRow = await prisma.userSession.findUnique({
        where: { id: rotated.userSessionId },
        select: { sessionId: true, userId: true, tenantId: true },
    });
    if (!sessionRow) return refused();

    // Reuse the jwt callback's own claim builder by asking it for a fresh
    // token, so `memberships` / `membershipsTruncated` come from the single
    // producer rather than a copy.
    // Imported from `@/auth` so the claims come from the SAME producer the
    // cookie path uses (`applyMembershipClaims`), not a copy of it.
    const { buildSessionClaims } = await import('@/auth');
    const claims = await buildSessionClaims({
        // 'inherit-satisfied': a refresh token is only issued alongside a
        // session that cleared the gate, and which farms are owed is answered
        // per request from that session's row (`resolveBearerSession`).
        mfa: 'inherit-satisfied',
        userId: sessionRow.userId,
        tenantId: sessionRow.tenantId,
        userSessionId: sessionRow.sessionId,
    });
    if (!claims) return refused();

    const accessToken = await encode({
        token: claims,
        secret: env.AUTH_SECRET,
        maxAge: ACCESS_TOKEN_TTL_SECONDS,
    });

    logger.info('native-auth.token_refreshed', {
        component: 'native-auth',
        userId: sessionRow.userId,
        tenantId: sessionRow.tenantId ?? undefined,
    });

    return NextResponse.json({
        accessToken,
        refreshToken: rotated.raw,
        tokenType: 'Bearer',
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        refreshExpiresAt: rotated.expiresAt.toISOString(),
    });
}

/** `rateLimit: false` because the handler limits itself, once it has the token. */
export const POST = withApiErrorHandling(handleRefresh, { rateLimit: false });
