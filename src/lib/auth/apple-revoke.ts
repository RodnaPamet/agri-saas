/**
 * Apple's two addresses for ending a Sign in with Apple link (#3881): exchange
 * a one-time code for a refresh token, and revoke that token.
 *
 * `/auth/revoke` is the only way to end the link without the person doing it by
 * hand (Apple TN3194), and it needs a token, which only a code gives.
 *
 * Nothing here throws, and nothing it logs names a person: a status, Apple's own
 * error word, and which client asked. The sources, with dates, are in
 * docs/implementation-notes/2026-12-28-apple-revoke.md.
 */
import { decodeJwt } from 'jose';

import { env } from '@/env';
import { appleAppCodesConfigured, mintAppleClientSecret } from '@/lib/auth/apple-client-secret';
import { logger } from '@/lib/observability/logger';

const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_TOKEN = 'https://appleid.apple.com/auth/token';
const APPLE_REVOKE = 'https://appleid.apple.com/auth/revoke';
/** Each call. A person is waiting, and their deletion is already recorded. */
const TIMEOUT_MS = 7_000;

/** Apple's documented error words. Anything else in the answer is not repeated. */
const APPLE_ERRORS = [
    'invalid_request', 'invalid_client', 'invalid_grant',
    'unauthorized_client', 'unsupported_grant_type', 'invalid_scope',
];

/** Which of our two clients asked, for a log line. */
const clientName = (clientId: string) => (clientId === env.APPLE_BUNDLE_ID ? 'app' : 'web');

async function askApple(
    step: 'exchange' | 'revoke',
    clientId: string,
    fields: Record<string, string>,
): Promise<Response | null> {
    const secret = mintAppleClientSecret(new Date(), clientId);
    if (!secret) return null;
    const about = { component: 'apple-link', step, client: clientName(clientId) };
    try {
        const res = await fetch(step === 'exchange' ? APPLE_TOKEN : APPLE_REVOKE, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams({ client_id: clientId, client_secret: secret, ...fields }),
            // The body carries the client secret: never re-send it anywhere else.
            redirect: 'error',
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.ok) return res;
        const said = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
        logger.warn('apple-link.refused', {
            ...about,
            status: res.status,
            appleError: APPLE_ERRORS.find((e) => e === said) ?? 'other',
        });
    } catch (err) {
        // The NAME only: a message could repeat what was sent.
        logger.warn('apple-link.unreachable', { ...about, error: err instanceof Error ? err.name : 'unknown' });
    }
    return null;
}

/**
 * The code the iPhone app was given, for a refresh token and the Apple user it
 * belongs to. No `redirect_uri`: Apple wants one only where the request that
 * produced the code had one.
 *
 * The identity token is read, not verified: it comes straight from Apple over
 * TLS in answer to our own request (OpenID Connect Core 3.1.3.7, point 6), and a
 * fetch of Apple's keys would be one more thing that can fail while a person
 * waits. Its audience and issuer are still checked.
 */
export async function exchangeAppCode(
    code: string,
): Promise<{ subject: string; refreshToken: string; clientId: string } | null> {
    const clientId = env.APPLE_BUNDLE_ID;
    if (!clientId || !appleAppCodesConfigured()) return null;
    const res = await askApple('exchange', clientId, { grant_type: 'authorization_code', code });
    if (!res) return null;
    try {
        const answer = (await res.json()) as { id_token?: unknown; refresh_token?: unknown };
        const claims = decodeJwt(String(answer.id_token));
        if (claims.iss !== APPLE_ISSUER || claims.aud !== clientId || !claims.sub) return null;
        if (typeof answer.refresh_token !== 'string') return null;
        return { subject: claims.sub, refreshToken: answer.refresh_token, clientId };
    } catch {
        logger.warn('apple-link.answer_unusable', { component: 'apple-link', client: 'app' });
        return null;
    }
}

/** True when Apple says the link is over. It also says so for one already over. */
export async function revokeAppleToken(clientId: string, refreshToken: string): Promise<boolean> {
    const res = await askApple('revoke', clientId, { token: refreshToken, token_type_hint: 'refresh_token' });
    return res !== null;
}
