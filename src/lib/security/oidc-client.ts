import { z } from 'zod';
import { randomBytes, createHash } from 'crypto';
import type { OidcConfig } from '@/app-layer/schemas/sso-config.schemas';
import { fetchPublicUrl } from './safe-fetch';

/**
 * Lightweight OIDC client for tenant-scoped enterprise SSO.
 *
 * This module handles:
 * - OpenID Connect Discovery (well-known endpoint)
 * - Authorization URL construction with PKCE
 * - Token exchange (authorization_code → id_token + access_token)
 * - ID token checks (issuer, audience, expiry, nonce) and claim extraction
 *
 * Uses native fetch — no external OIDC libraries required.
 */

// ─── Types ───────────────────────────────────────────────────────────

export interface OidcDiscoveryDocument {
    issuer: string;
    authorization_endpoint: string;
    token_endpoint: string;
    userinfo_endpoint?: string;
    jwks_uri: string;
}

export interface OidcTokenResponse {
    id_token: string;
    access_token: string;
    token_type: string;
    expires_in?: number;
    refresh_token?: string;
}

export interface OidcUserClaims {
    sub: string;          // Subject identifier (unique per IdP)
    email?: string;
    email_verified?: boolean;
    name?: string;
    given_name?: string;
    family_name?: string;
}

export interface OidcStatePayload {
    tenantSlug: string;
    providerId: string;
    codeVerifier: string;
    nonce: string;
    /** A same-origin relative path, or null (#3205). */
    returnTo?: string | null;
}

// ─── Discovery ───────────────────────────────────────────────────────

const discoveryCache = new Map<string, { doc: OidcDiscoveryDocument; expiresAt: number }>();

/**
 * Fetch OIDC discovery document from issuer's well-known endpoint.
 * Caches results for 1 hour.
 */
export async function discoverOidc(config: OidcConfig): Promise<OidcDiscoveryDocument> {
    const discoveryUrl = config.discoveryUrl
        ?? `${config.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`;

    const cached = discoveryCache.get(discoveryUrl);
    if (cached && cached.expiresAt > Date.now()) {
        assertConfiguredIssuer(cached.doc, config);
        return cached.doc;
    }

    // SSRF: operator-supplied URL, fetched server-side. `fetchPublicUrl`
    // re-applies the host policy at EVERY redirect hop — a check before a
    // plain `fetch` is worthless here, because `fetch` follows redirects and
    // the responder chooses where the request lands (#708). Redirects are
    // allowed on discovery because real issuers use them; each one is checked.
    const res = await fetchPublicUrl(discoveryUrl, {
        headers: { Accept: 'application/json' },
        timeoutMs: 10_000,
        maxRedirects: 3,
    });

    if (!res.ok) {
        throw new Error(`OIDC discovery failed: ${res.status} ${res.statusText}`);
    }

    const doc = await res.json() as OidcDiscoveryDocument;

    // Basic validation
    if (!doc.issuer || !doc.authorization_endpoint || !doc.token_endpoint) {
        throw new Error('OIDC discovery document missing required fields');
    }
    assertConfiguredIssuer(doc, config);

    discoveryCache.set(discoveryUrl, {
        doc,
        expiresAt: Date.now() + 3600_000, // 1 hour
    });

    return doc;
}

/**
 * The document must describe the issuer this farm configured (OpenID Connect
 * Discovery 1.0 §4.3). Checked on a cache hit too: the cache is keyed by URL,
 * and two farms may point one `discoveryUrl` at different issuers.
 *
 * A trailing slash is the one tolerated difference, because `discoverOidc`
 * itself strips it to build the URL.
 */
function assertConfiguredIssuer(doc: OidcDiscoveryDocument, config: OidcConfig): void {
    const bare = (v: string) => v.replace(/\/$/, '');
    if (bare(doc.issuer) !== bare(config.issuer)) {
        throw new Error('OIDC discovery document names a different issuer');
    }
}

// ─── PKCE ────────────────────────────────────────────────────────────

export function generateCodeVerifier(): string {
    return randomBytes(32).toString('base64url');
}

export function generateCodeChallenge(verifier: string): string {
    return createHash('sha256').update(verifier).digest('base64url');
}

export function generateNonce(): string {
    return randomBytes(16).toString('base64url');
}

// The `state` parameter is no longer an encoding of this payload: it is a
// random token, and the payload (verifier and nonce included) is sealed in a
// browser-bound cookie by `@/lib/security/sso-flow-binding` (#3205). Carrying
// the verifier in the URL had made PKCE compare the state with itself.

// ─── Authorization URL ───────────────────────────────────────────────

export function buildAuthorizationUrl(
    discovery: OidcDiscoveryDocument,
    config: OidcConfig,
    callbackUrl: string,
    state: string,
    codeChallenge: string,
    nonce: string
): string {
    const params = new URLSearchParams({
        response_type: 'code',
        client_id: config.clientId,
        redirect_uri: callbackUrl,
        scope: config.scopes.join(' '),
        state,
        nonce,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
    });

    return `${discovery.authorization_endpoint}?${params.toString()}`;
}

// ─── Token Exchange ──────────────────────────────────────────────────

export async function exchangeCodeForTokens(
    discovery: OidcDiscoveryDocument,
    config: OidcConfig,
    code: string,
    callbackUrl: string,
    codeVerifier: string
): Promise<OidcTokenResponse> {
    const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: callbackUrl,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code_verifier: codeVerifier,
    });

    // `token_endpoint` comes out of the FETCHED discovery document, so a
    // hostile or compromised IdP chooses it — it gets the same host policy as
    // the discovery URL itself.
    //
    // `maxRedirects: 0` is deliberate and is the sharper half. This body
    // carries `client_secret`. Following a redirect would re-send it to
    // whatever host the responder named, which turns a redirect into a
    // credential-exfiltration primitive — and a 303 would additionally rewrite
    // the method. A token endpoint has no legitimate reason to redirect, so a
    // redirect here is refused rather than followed.
    const res = await fetchPublicUrl(discovery.token_endpoint, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
        },
        body: body.toString(),
        timeoutMs: 15_000,
        maxRedirects: 0,
    });

    if (!res.ok) {
        const errorBody = await res.text().catch(() => 'unknown');
        throw new Error(`OIDC token exchange failed: ${res.status} ${errorBody}`);
    }

    const tokens = await res.json() as OidcTokenResponse;

    if (!tokens.id_token) {
        throw new Error('OIDC token response missing id_token');
    }

    return tokens;
}

// ─── ID Token Claims Extraction ──────────────────────────────────────

/**
 * Extract the profile claims from an ID token (JWT). Decoding only: the caller
 * establishes that the token is for this sign-in with {@link verifyIdToken}.
 */
export function extractIdTokenClaims(idToken: string): OidcUserClaims {
    const ClaimsSchema = z.object({
        sub: z.string().min(1),
        email: z.string().email().optional(),
        // Some providers send the string form. Anything else is not a yes.
        email_verified: z.preprocess(
            (v) => (v === undefined ? undefined : v === true || v === 'true'),
            z.boolean().optional(),
        ),
        name: z.string().optional(),
        given_name: z.string().optional(),
        family_name: z.string().optional(),
    });

    return ClaimsSchema.parse(decodeIdTokenPayload(idToken));
}

function decodeIdTokenPayload(idToken: string): unknown {
    const parts = idToken.split('.');
    if (parts.length !== 3) {
        throw new Error('Invalid ID token format');
    }
    return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
}

/** Clock difference allowed between this server and the provider's. */
const ID_TOKEN_CLOCK_SKEW_SECONDS = 60;

/**
 * Was this ID token issued BY the configured provider, FOR this client, for
 * THIS sign-in, and is it still valid? Throws otherwise.
 *
 * OpenID Connect Core 3.1.3.7 lets a client skip the signature when the token
 * arrives straight from the token endpoint over TLS, which is the only way one
 * arrives here. It does not let it skip any of the checks below.
 */
export function verifyIdToken(
    idToken: string,
    expected: { issuer: string; clientId: string; nonce: string },
    nowSeconds = Math.floor(Date.now() / 1000),
): void {
    const payload = z.object({
        iss: z.string(),
        aud: z.union([z.string(), z.array(z.string()).min(1)]),
        azp: z.string().optional(),
        exp: z.number(),
    }).parse(decodeIdTokenPayload(idToken));

    if (payload.iss !== expected.issuer) {
        throw new Error('ID token was issued by a different issuer');
    }
    const audience = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audience.includes(expected.clientId)) {
        throw new Error('ID token was issued for a different client');
    }
    // With several audiences the token must say which of them asked for it.
    if (audience.length > 1 && !payload.azp) {
        throw new Error('ID token names several audiences and no authorized party');
    }
    if (payload.azp && payload.azp !== expected.clientId) {
        throw new Error('ID token was authorized for a different client');
    }
    if (payload.exp + ID_TOKEN_CLOCK_SKEW_SECONDS <= nowSeconds) {
        throw new Error('ID token has expired');
    }
    if (!validateIdTokenNonce(idToken, expected.nonce)) {
        throw new Error('ID token nonce does not match this sign-in');
    }
}

/**
 * Validate ID token nonce matches the expected value.
 */
export function validateIdTokenNonce(idToken: string, expectedNonce: string): boolean {
    try {
        const parts = idToken.split('.');
        if (parts.length !== 3) return false;
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        return payload.nonce === expectedNonce;
    } catch {
        return false;
    }
}

// ─── Test Helpers ────────────────────────────────────────────────────

/** @internal — exposed for testing only */
export function _clearDiscoveryCache(): void {
    discoveryCache.clear();
}
