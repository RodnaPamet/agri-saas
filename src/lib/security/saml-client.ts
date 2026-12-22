import { randomBytes } from 'crypto';

import {
    InMemoryCacheProvider,
    SAML,
    ValidateInResponseTo,
    type CacheProvider,
    type SamlConfig as NodeSamlConfig,
} from '@node-saml/node-saml';
import { DOMParser } from '@xmldom/xmldom';

import type { SamlConfig } from '@/app-layer/schemas/sso-config.schemas';
import { getRedis } from '@/lib/redis';

/**
 * SAML 2.0 Client for tenant-scoped enterprise SSO.
 *
 * Architecture choice: @node-saml/node-saml
 *
 * Rationale:
 * - Most mature and actively maintained SAML library for Node.js
 * - Handles AuthnRequest generation, response parsing, XML-DSig validation
 * - Used under the hood by passport-saml, but usable standalone
 * - No dependency on Express/passport — fits Next.js App Router cleanly
 * - Dynamic per-request configuration (essential for multi-tenant)
 *
 * Alternative considered: saml-jackson (BoxyHQ)
 * - Overkill for this use case — it's a full SAML proxy/service
 * - Adds unnecessary infrastructure complexity
 * - We only need client-side SP functionality
 */

// ─── Types ───────────────────────────────────────────────────────────

export interface SamlAuthRequest {
    /** URL to redirect the user to (IdP's SSO endpoint with SAMLRequest) */
    redirectUrl: string;
    /** RelayState value for round-trip context */
    relayState: string;
}

export interface SamlValidatedResponse {
    /** SAML NameID (unique subject identifier) */
    nameId: string;
    /** Email address from attributes or NameID */
    email: string | null;
    /** Display name from attributes */
    name: string | null;
    /** Raw SAML profile for debugging */
    sessionIndex: string | null;
}

export interface SamlRelayState {
    tenantSlug: string;
    providerId: string;
    /** A same-origin relative path, or null (#3205). */
    returnTo?: string | null;
    /** The ID of the AuthnRequest this browser sent; the response must answer it. */
    requestId: string;
}

// RelayState is no longer an encoding of this payload: it is a random token,
// and the payload is sealed in a browser-bound cookie by
// `@/lib/security/sso-flow-binding` (#3205).

// ─── Request binding and replay ─────────────────────────────────────

/** A fresh AuthnRequest ID. An XML ID may not start with a digit. */
export function newSamlRequestId(): string {
    return `_${randomBytes(20).toString('hex')}`;
}

/**
 * Remembers used assertions when Redis is not configured, which production
 * always has (`src/env.ts`). One process, one memory.
 */
const localAssertions = new InMemoryCacheProvider();

/**
 * The two things node-saml asks a store for.
 *
 * REQUEST IDS are not stored anywhere: the ID of the one request this browser
 * sent is sealed in its flow cookie, so the store answers for that ID and for
 * no other. A response addressed to somebody else's request is refused even
 * though it is correctly signed.
 *
 * ASSERTION IDS are kept in the durable Redis until the assertion expires, so
 * each is accepted once. Keyed by provider: one farm's provider must not be
 * able to use up an ID on behalf of another's. A Redis that is configured and
 * failing THROWS, which refuses the sign-in; "could not check" is not "new".
 */
function samlCache(providerId: string, requestId: string): CacheProvider {
    // The library reads the stored value as the time the request was sent. The
    // sealed cookie carries its own, shorter, expiry, so "now" is right here.
    let sentAt: string | null = new Date().toISOString();
    const take = async (key: string | null) => {
        const value = key === requestId ? sentAt : null;
        if (value) sentAt = null;
        return value;
    };
    return {
        saveAsync: async (_key, value) => ({ value, createdAt: Date.now() }),
        getAsync: async (key) => (key === requestId ? sentAt : null),
        removeAsync: take,
        consumeAsync: take,
        saveIfAbsentAsync: async (key, value, expiresAtMs) => {
            const scoped = `saml:assertion:${providerId}:${key}`;
            const redis = getRedis();
            if (!redis) return localAssertions.saveIfAbsentAsync(scoped, value, expiresAtMs);
            const ttlMs = Math.max(1, Math.ceil(expiresAtMs - Date.now()));
            return (await redis.set(scoped, '1', 'PX', ttlMs, 'NX')) === 'OK';
        },
    };
}

// ─── SAML Instance Builder ──────────────────────────────────────────

/**
 * Build a SAML instance configured for a specific tenant's IdP.
 * Creates a new instance per request (no shared state — critical for multi-tenant).
 *
 * Typed as the library's own config on purpose: while this was `any`, the
 * certificate went in under a key the installed version no longer reads, and
 * nothing said so.
 */
export function buildSamlInstance(
    config: SamlConfig,
    callbackUrl: string,
    issuer: string,
    flow: { providerId: string; requestId: string },
): SAML {
    const samlOptions: NodeSamlConfig = {
        callbackUrl,
        issuer,
        // The assertion must be addressed to this farm's SP, not to another's.
        audience: issuer,
        // IdP configuration
        entryPoint: config.ssoUrl,
        idpIssuer: config.entityId,
        idpCert: config.certificate ?? '',
        // The whole response is signed, which is what lets
        // `validateSamlResponse` trust the attributes of its root element.
        wantAuthnResponseSigned: true,
        wantAssertionsSigned: false,
        // The response answers THIS request, and each assertion is used once.
        generateUniqueId: () => flow.requestId,
        validateInResponseTo: ValidateInResponseTo.always,
        rejectReplayedAssertions: true,
        cacheProvider: samlCache(flow.providerId, flow.requestId),
        // NameID format
        identifierFormat: config.nameIdFormat
            ?? 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress',
        // Signature
        signatureAlgorithm: 'sha256',
        digestAlgorithm: 'sha256',
        // Disable request signing by default (most enterprise IdPs don't require it)
        authnRequestBinding: 'HTTP-Redirect',
    };

    return new SAML(samlOptions);
}

/**
 * The library only logs a Destination that is not ours. SAML bindings §3.5.5.2
 * requires a signed response to carry it and the receiver to check it. Read
 * after validation, from the root element the verified signature covers.
 */
function assertDestination(samlResponseBody: string, callbackUrl: string): void {
    const xml = Buffer.from(samlResponseBody, 'base64').toString('utf8');
    const root = new DOMParser().parseFromString(xml, 'text/xml').documentElement;
    if (root?.getAttribute('Destination') !== callbackUrl) {
        throw new Error('SAML response is addressed to another endpoint');
    }
}

/**
 * Generate a SAML AuthnRequest and return the redirect URL.
 */
export async function generateAuthnRequest(
    saml: SAML,
    relayState: string
): Promise<string> {
    const url = await saml.getAuthorizeUrlAsync(relayState, undefined, {});
    return url;
}

/**
 * Validate a SAML response (POST to ACS) and extract the authenticated profile.
 */
export async function validateSamlResponse(
    saml: SAML,
    samlResponseBody: string
): Promise<SamlValidatedResponse> {
    const { profile } = await saml.validatePostResponseAsync({
        SAMLResponse: samlResponseBody,
    } as Record<string, string>);

    assertDestination(samlResponseBody, saml.options.callbackUrl);

    if (!profile) {
        throw new Error('SAML response validation failed: no profile returned');
    }

    // Extract NameID — this is the primary subject identifier
    const nameId = profile.nameID;
    if (!nameId) {
        throw new Error('SAML response missing NameID');
    }

    // Extract email: prefer explicit attribute, fall back to NameID if it looks like an email
    let email: string | null = null;
    if (profile.email && typeof profile.email === 'string') {
        email = profile.email.toLowerCase();
    } else if (
        typeof profile.mail === 'string'
    ) {
        email = (profile.mail as string).toLowerCase();
    } else if (nameId.includes('@')) {
        email = nameId.toLowerCase();
    }

    // Extract display name
    let name: string | null = null;
    if (profile.displayName && typeof profile.displayName === 'string') {
        name = profile.displayName;
    } else if (profile.givenName || profile.familyName) {
        const parts = [profile.givenName, profile.familyName].filter(Boolean);
        name = parts.join(' ') || null;
    }

    return {
        nameId,
        email,
        name,
        sessionIndex: profile.sessionIndex ?? null,
    };
}

/**
 * Generate SP metadata XML for the tenant's SAML configuration.
 * Useful for automated IdP configuration via metadata exchange.
 */
export function generateSpMetadata(
    saml: SAML,
    signingCert?: string
): string {
    const decryptionCert = signingCert ?? '';
    return saml.generateServiceProviderMetadata(decryptionCert, signingCert);
}
