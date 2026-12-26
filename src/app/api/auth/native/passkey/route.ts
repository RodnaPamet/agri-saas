/**
 * `POST /api/auth/native/passkey` — the phone signs in with a passkey
 * (#3478, owner 2026-12-10).
 *
 * The phone asked `POST /api/auth/passkey/options` for a challenge, iOS
 * produced an assertion with Face ID, and this exchanges it for the same
 * token pair every native sign-in returns. Shaped like `native/apple`,
 * minus two things on purpose:
 *
 *   - It creates no account. A passkey is added by a signed-in person, so an
 *     assertion that names no stored passkey is simply refused.
 *   - It issues no `PENDING_MFA` ticket. A passkey IS the second factor
 *     (owner ruling), so the session is minted MFA-satisfied — the
 *     `'passkey'` claim source says so at the call.
 *
 * Every failure is the same `400 invalid_grant`, as on the Apple route: an
 * unknown passkey, a bad signature and a spent challenge must not be told
 * apart by a caller.
 */
import { NextRequest, NextResponse } from 'next/server';
import { encode } from 'next-auth/jwt';

import { env } from '@/env';
import { logger } from '@/lib/observability/logger';
import { withApiErrorHandling } from '@/lib/errors/api';
import { SIGN_IN_ADDRESS_LIMIT } from '@/lib/security/rate-limit';
import { recordNewSession } from '@/lib/security/session-tracker';
import { SESSION_MAX_AGE_SECONDS } from '@/lib/auth/session-lifetime';
import { ACCESS_TOKEN_TTL_SECONDS, issueRefreshToken } from '@/lib/auth/native/refresh-tokens';
import { verifyPasskeySignIn } from '@/app-layer/usecases/passkeys';
import { NativePasskeySignInSchema } from '@/lib/schemas';

export const runtime = 'nodejs';

function refused(): NextResponse {
    return NextResponse.json({ error: 'invalid_grant' }, { status: 400 });
}

async function buildClaims(userId: string, tenantId: string | null, userSessionId: string) {
    const { buildSessionClaims } = await import('@/auth');
    return buildSessionClaims({ userId, tenantId, userSessionId, mfa: 'passkey' });
}

async function handlePasskeySignIn(req: NextRequest): Promise<NextResponse> {
    const parsed = NativePasskeySignInSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return refused();

    const who = await verifyPasskeySignIn({
        challengeId: parsed.data.challengeId,
        response: parsed.data.response,
    });
    if (!who) return refused();
    const { userId } = who;

    // The tenant the session starts on is the account's own primary, as on
    // every other native sign-in.
    const probe = await buildClaims(userId, null, 'pending');
    if (!probe) return refused();
    const tenantId = probe.tenantId ?? null;

    const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
    const recorded = await recordNewSession({ userId, tenantId, expiresAt, mfaByPasskey: true });
    const claims = await buildClaims(userId, tenantId, recorded.sessionId);
    if (!claims) return refused();

    const [accessToken, refresh] = await Promise.all([
        encode({ token: claims, secret: env.AUTH_SECRET, maxAge: ACCESS_TOKEN_TTL_SECONDS }),
        issueRefreshToken({ userSessionRowId: recorded.rowId, userId, tenantId, sessionExpiresAt: expiresAt }),
    ]);

    logger.info('passkey-native.completed', {
        component: 'passkeys',
        userId,
        tenantId: tenantId ?? undefined,
    });

    return NextResponse.json({
        accessToken,
        refreshToken: refresh.raw,
        tokenType: 'Bearer',
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        refreshExpiresAt: refresh.expiresAt.toISOString(),
        termsPending: claims.termsPending === true,
        accessPending: claims.accessPending === true,
        // OD33: an existing account the age-declaration flag asks; answered
        // by `POST /api/auth/confirm-age`. Asked after the terms.
        agePending: claims.agePending === true,
    });
}

export const POST = withApiErrorHandling(handlePasskeySignIn, {
    rateLimit: { config: SIGN_IN_ADDRESS_LIMIT, scope: 'native-auth-passkey' },
});
