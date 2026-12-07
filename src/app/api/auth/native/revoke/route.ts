/**
 * POST /api/auth/native/revoke — sign THIS DEVICE out.
 *
 * Unauthenticated BY CONSTRUCTION, like `/token/refresh`: the refresh token IS
 * the credential. Same abuse position, so the same pre-auth rate-limit tier.
 *
 * ── it answers 200 even for a token it has never seen ──
 *
 * RFC 7009: a revocation endpoint responds 200 both when it revoked something
 * and when the token was invalid. Two reasons that is right here rather than
 * merely permissive:
 *
 *   · an oracle — 404 for unknown and 200 for known would let anyone holding a
 *     candidate token ask whether it exists;
 *   · idempotency — sign-out is retried on a flaky network, and a second attempt
 *     must not surface an error for work that already succeeded.
 *
 * So the client cannot learn whether anything happened, and does not need to:
 * it drops its tokens regardless. A malformed body is the one exception, because
 * that is the caller's own bug rather than a statement about any token.
 *
 * ── why this exists at all ──
 *
 * `/api/auth/logout` clears a cookie and nothing else, and the three real revoke
 * routes are tenant-scoped (`/api/t/{slug}/security/sessions/...`). A native
 * sign-out is not tenant-scoped — the user is leaving the app, and may hold
 * several farms. Without this, clearing local state leaves the refresh token
 * valid, so anything holding it can mint a fresh access token after "sign-out".
 * See #1204.
 */
import { NextRequest, NextResponse } from 'next/server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { logger } from '@/lib/observability/logger';
import { revokeSessionByRefreshToken } from '@/lib/auth/native/refresh-tokens';

export const runtime = 'nodejs';

/** One answer for every outcome — see the docblock. */
const ACKNOWLEDGED = () => NextResponse.json({ revoked: true }, { status: 200 });

async function handleRevoke(req: NextRequest): Promise<NextResponse> {
    let body: unknown;
    try {
        body = await req.json();
    } catch {
        return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
    }

    const refreshToken =
        typeof body === 'object' && body !== null && 'refreshToken' in body
            ? (body as { refreshToken: unknown }).refreshToken
            : undefined;
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
        return NextResponse.json({ error: 'invalid_request' }, { status: 400 });
    }

    const { matched } = await revokeSessionByRefreshToken(refreshToken, 'native_sign_out');

    // Logged at INFO with no token material. The `matched` flag stays server-side
    // precisely because the response must not carry it.
    logger.info('native-auth.session_revoked', {
        component: 'native-auth',
        matched,
    });

    return ACKNOWLEDGED();
}

export const POST = withApiErrorHandling(handleRevoke, {
    // The Edge owns this route's budget — #3259, owner ruling 2026-12-07.
    //
    // This line read `rateLimit: { config: LOGIN_LIMIT, scope: … }`. Unlike
    // the three GET legs next door, that DID execute — and `buildRateLimitKey`
    // resolves an unauthenticated caller to `<scope>:ip:<ip>:anon`, so that
    // preset's 15-minute lockout was IP-wide: ten attempts from one carrier
    // NAT egress locked everyone behind it out of signing in for a quarter of
    // an hour. `classifyEndpoint` puts every native handoff leg in the Edge
    // 'high' tier instead — 10/min per (IP, ua-hash), no lockout, so a shared
    // egress recovers in a minute.
    //
    // The `scope` stays and the CONFIG is dropped, which leaves the wrapper's
    // default `API_MUTATION_LIMIT` (60/min, no lockout) as a Node-side
    // backstop for the case where the Edge limiter fails open — it has a
    // global circuit breaker — while keeping this route's counter
    // attributable rather than folded into the shared `api-mutation` bucket.
    rateLimit: { scope: 'native-session-revoke' },
});
