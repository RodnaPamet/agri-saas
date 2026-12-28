/**
 * Asking Google or Apple who somebody is, for an account that already exists
 * (#3741).
 *
 * NextAuth's own OAuth flow cannot do this: it answers "sign this person in",
 * and connecting must answer only "which identity is this", for a session that
 * is already open. So the browser goes to the provider with OUR state and comes
 * back to the callback address NextAuth uses, which is the only one registered
 * with either provider. `[...nextauth]/route.ts` tells the two apart by the
 * state's prefix; a NextAuth state is an encrypted JWT and never carries it.
 *
 * State, PKCE verifier and nonce are all derived from one random ticket with
 * AUTH_SECRET, so the database keeps two hashes and nothing that can be
 * replayed.
 */
import { createHash, createHmac } from 'node:crypto';

import { createRemoteJWKSet, jwtVerify } from 'jose';

import { env } from '@/env';
import { appleSignInConfigured, hashNonce, verifyAppleIdentityToken } from '@/lib/auth/apple';
import { appleWebConfigured, mintAppleClientSecret } from '@/lib/auth/apple-client-secret';
import { logger } from '@/lib/observability/logger';

export const CONNECT_PROVIDERS = ['google', 'apple'] as const;
export type ConnectProvider = (typeof CONNECT_PROVIDERS)[number];

const STATE_PREFIX = 'agconnect.';
const TOKEN_TIMEOUT_MS = 15_000;

const GOOGLE_AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';
const GOOGLE_JWKS = new URL('https://www.googleapis.com/oauth2/v3/certs');
const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const APPLE_AUTHORIZE = 'https://appleid.apple.com/auth/authorize';
const APPLE_TOKEN = 'https://appleid.apple.com/auth/token';

export function sha256(raw: string): string {
    return createHash('sha256').update(raw).digest('hex');
}

function derive(use: 'state' | 'pkce' | 'nonce', input: string): string {
    return createHmac('sha256', env.AUTH_SECRET ?? '')
        .update(`sign-in-connect:${use}:${input}`)
        .digest('base64url');
}

export function stateForTicket(ticket: string): string {
    return `${STATE_PREFIX}${derive('state', ticket)}`;
}

export function isConnectState(state: string | null): state is string {
    return state !== null && state.startsWith(STATE_PREFIX);
}

/** Where a provider can be connected from on this deployment. */
export function connectAvailability(provider: ConnectProvider): { web: boolean; app: boolean } {
    if (provider === 'google') {
        const on = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
        return { web: on, app: on };
    }
    return { web: appleWebConfigured(), app: appleSignInConfigured('native') };
}

/** NextAuth's own callback, on the origin NextAuth builds it from. */
function callbackUrl(provider: ConnectProvider): string {
    const base = env.NEXTAUTH_URL ?? env.APP_URL ?? '';
    return new URL(`/api/auth/callback/${provider}`, base).toString();
}

export function authorizeUrl(provider: ConnectProvider, state: string): string {
    const url = new URL(provider === 'google' ? GOOGLE_AUTHORIZE : APPLE_AUTHORIZE);
    const nonce = derive('nonce', state);
    const params: Record<string, string> = {
        client_id: (provider === 'google' ? env.GOOGLE_CLIENT_ID : env.APPLE_SERVICES_ID) ?? '',
        redirect_uri: callbackUrl(provider),
        response_type: 'code',
        state,
        code_challenge: createHash('sha256').update(derive('pkce', state)).digest('base64url'),
        code_challenge_method: 'S256',
        ...(provider === 'google'
            ? {
                  scope: 'openid',
                  nonce,
                  // Always ask which account. Without it Google can answer
                  // silently with whoever is signed in to the browser.
                  prompt: 'select_account',
              }
            : {
                  // No scope, so Apple may answer by GET (`query`). With one it
                  // insists on a cross-site POST, which our Lax cookie would
                  // not travel with. The address is not needed: the person
                  // already has an account.
                  response_mode: 'query',
                  // `verifyAppleIdentityToken` expects the hash in the claim,
                  // as the native flow sends it.
                  nonce: hashNonce(nonce),
              }),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    return url.toString();
}

let googleJwks: ReturnType<typeof createRemoteJWKSet> | null = null;

async function googleSubject(idToken: string, nonce: string): Promise<string | null> {
    googleJwks ??= createRemoteJWKSet(GOOGLE_JWKS);
    const { payload } = await jwtVerify(idToken, googleJwks, {
        issuer: GOOGLE_ISSUERS,
        audience: env.GOOGLE_CLIENT_ID ?? '',
    });
    if (payload.nonce !== nonce) return null;
    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
}

/** Who the provider named, and what ends the link again. */
export interface ProviderAnswer {
    subject: string;
    /** Lives in memory only, unless Apple could not be reached (#3881). */
    refreshToken: string | null;
}

/**
 * Exchange the provider's code and return WHO it named, or null for every
 * failure. Connecting needs nothing else, so the tokens stop here.
 */
export async function resolveProviderSubject(
    provider: ConnectProvider,
    code: string,
    state: string,
): Promise<string | null> {
    return (await resolveProviderAnswer(provider, code, state))?.subject ?? null;
}

export async function resolveProviderAnswer(
    provider: ConnectProvider,
    code: string,
    state: string,
): Promise<ProviderAnswer | null> {
    try {
        const clientId = provider === 'google' ? env.GOOGLE_CLIENT_ID : env.APPLE_SERVICES_ID;
        const clientSecret = provider === 'google' ? env.GOOGLE_CLIENT_SECRET : mintAppleClientSecret();
        if (!clientId || !clientSecret) return null;

        const res = await fetch(provider === 'google' ? GOOGLE_TOKEN : APPLE_TOKEN, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
            body: new URLSearchParams({
                grant_type: 'authorization_code',
                code,
                client_id: clientId,
                client_secret: clientSecret,
                redirect_uri: callbackUrl(provider),
                code_verifier: derive('pkce', state),
            }),
            // The body carries the client secret: never re-send it anywhere else.
            redirect: 'error',
            signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
        });
        if (!res.ok) {
            logger.warn('sign-in-connect.token_exchange_refused', {
                component: 'sign-in-connect', provider, status: res.status,
            });
            return null;
        }
        const answer = (await res.json()) as { id_token?: unknown; refresh_token?: unknown };
        const idToken = answer.id_token;
        if (typeof idToken !== 'string') return null;

        const nonce = derive('nonce', state);
        const refreshToken = typeof answer.refresh_token === 'string' ? answer.refresh_token : null;
        if (provider === 'google') {
            const subject = await googleSubject(idToken, nonce);
            return subject ? { subject, refreshToken } : null;
        }
        const verified = await verifyAppleIdentityToken({ identityToken: idToken, rawNonce: nonce, flow: 'web' });
        return verified.ok ? { subject: verified.identity.appleUserId, refreshToken } : null;
    } catch (err) {
        logger.warn('sign-in-connect.provider_answer_unusable', {
            component: 'sign-in-connect', provider, error: err instanceof Error ? err.message : String(err),
        });
        return null;
    }
}
