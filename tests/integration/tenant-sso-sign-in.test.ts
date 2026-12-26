/**
 * A farm's own identity provider signs somebody in: the real callback, the
 * real usecase and a real database, with the provider's two HTTP answers
 * supplied here.
 *
 * Tenant SSO is OFF in production (owner ruling 2026-11-18). The flag is on in
 * this file because these are the rules that have to hold before it is turned
 * on; the off state is tests/unit/tenant-sso-turned-off.test.ts.
 */
jest.mock('@/lib/auth/tenant-sso-availability', () => ({
    isTenantSsoEnabled: async () => true,
    assertTenantSsoEnabled: async () => undefined,
}));

const mockJar = new Map<string, string>();
/** Set by a test that calls a route as the phone does, with a bearer. */
let mockAuthorization = '';
jest.mock('next/headers', () => ({
    cookies: async () => ({
        get: (name: string) => (mockJar.has(name) ? { name, value: mockJar.get(name) } : undefined),
        set: (name: string, value: string) => void mockJar.set(name, value),
        getAll: () => [...mockJar].map(([name, value]) => ({ name, value })),
    }),
    headers: async () => new Headers(mockAuthorization ? { authorization: mockAuthorization } : {}),
}));

jest.mock('@/lib/security/password-check', () => ({
    checkPasswordAgainstHIBP: async () => ({ breached: false }),
}));

const mockFetchPublicUrl = jest.fn();
jest.mock('@/lib/security/safe-fetch', () => ({
    ...jest.requireActual('@/lib/security/safe-fetch'),
    fetchPublicUrl: (...args: unknown[]) => mockFetchPublicUrl(...args),
}));

import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';
import { DB_AVAILABLE } from './db-helper';
import prisma from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';
import { SSO_FLOW_COOKIE, sealSsoFlow } from '@/lib/security/sso-flow-binding';
import { sessionCookieName } from '@/lib/auth/sso-session';
import { GET as oidcCallback } from '@/app/api/auth/sso/oidc/callback/route';
import { POST as issueTokens } from '@/app/api/auth/token/route';
import { POST as refreshTokens } from '@/app/api/auth/token/refresh/route';
import { POST as passkeyOptions } from '@/app/api/account/passkeys/options/route';
import { POST as addPasskey } from '@/app/api/account/passkeys/route';
import { POST as changePassword } from '@/app/api/auth/change-password/route';
import { auth, authOptions } from '@/auth';
import { decode } from 'next-auth/jwt';
import { env } from '@/env';
import { recordNewSession } from '@/lib/security/session-tracker';
import { markEmailVerifiedByIdp } from '@/lib/auth/email-verified-by-idp';
import { TERMS_VERSION } from '@/lib/legal/terms';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const ISSUER = 'https://idp.example.com';
const CLIENT_ID = 'client-123';

function unsignedJwt(payload: Record<string, unknown>): string {
    const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    return `${part({ alg: 'RS256' })}.${part(payload)}.${part('sig')}`;
}

describeFn('sign-in through a farm OIDC provider', () => {
    const run = randomUUID().slice(0, 8);
    const domain = `farm-${run}.example.com`;
    const unproved = `other-${run}.example.com`;
    let farm: { id: string; slug: string };
    let providerId: string;

    beforeAll(async () => {
        farm = await prisma.tenant.create({
            data: { name: `SSO ${run}`, slug: `sso-${run}` },
            select: { id: true, slug: true },
        });
        const provider = await prisma.tenantIdentityProvider.create({
            data: {
                tenantId: farm.id,
                type: 'OIDC',
                name: 'IdP',
                isEnabled: true,
                emailDomains: [domain, unproved],
                verifiedDomains: [domain],
                configJson: {
                    issuer: ISSUER,
                    clientId: CLIENT_ID,
                    clientSecret: 'fixture-value',
                    scopes: ['openid', 'email'],
                    _jit: { allowJitProvisioning: true, jitDefaultRole: 'READER' },
                },
            },
        });
        providerId = provider.id;
    });

    beforeEach(() => {
        mockJar.clear();
        mockAuthorization = '';
        mockFetchPublicUrl.mockReset();
    });

    async function member() {
        const email = `m-${randomUUID().slice(0, 8)}@${domain}`;
        const user = await prisma.user.create({
            data: { email, emailHash: hashForLookup(email), name: 'M', emailVerified: new Date() },
        });
        await prisma.tenantMembership.create({
            data: { tenantId: farm.id, userId: user.id, role: 'READER', status: 'ACTIVE' },
        });
        return { id: user.id, email };
    }

    /** Runs the callback. `claims` overrides what the ID token says. */
    async function signIn(
        email: string,
        claims: Record<string, unknown> = {},
        discoveredIssuer = ISSUER,
    ): Promise<string | null> {
        const nonce = randomUUID();
        const flow = sealSsoFlow({
            tenantSlug: farm.slug, providerId, codeVerifier: 'v', nonce, returnTo: null,
        });
        mockJar.set(SSO_FLOW_COOKIE, flow.cookie);
        const idToken = unsignedJwt({
            iss: ISSUER,
            aud: CLIENT_ID,
            exp: Math.floor(Date.now() / 1000) + 300,
            nonce,
            sub: `sub-${email}`,
            email,
            email_verified: true,
            ...claims,
        });
        mockFetchPublicUrl.mockImplementation(async (url: string) =>
            Response.json(
                url.includes('openid-configuration')
                    ? {
                        issuer: discoveredIssuer,
                        authorization_endpoint: `${ISSUER}/authorize`,
                        token_endpoint: `${ISSUER}/token`,
                        jwks_uri: `${ISSUER}/jwks`,
                    }
                    : { id_token: idToken, access_token: 'a', token_type: 'Bearer' },
            ),
        );
        const { _clearDiscoveryCache } = await import('@/lib/security/oidc-client');
        _clearDiscoveryCache();
        const res = await oidcCallback(
            new NextRequest(`http://localhost:3000/api/auth/sso/oidc/callback?code=c&state=${flow.state}`),
        );
        return new URL(res.headers.get('location') ?? '', 'http://localhost:3000').searchParams.get('error');
    }

    const linksOf = (userId: string) => prisma.userIdentityLink.count({ where: { userId } });

    it('control: a verified address of a member signs in and is linked', async () => {
        const m = await member();
        expect(await signIn(m.email)).toBeNull();
        expect(await linksOf(m.id)).toBe(1);
        expect(mockJar.get(sessionCookieName())).toBeTruthy();
    });

    it.each([
        ['absent', undefined],
        ['false', false],
        ['the string "false"', 'false'],
    ])('does not choose an account by an address whose verification is %s', async (_n, value) => {
        const m = await member();
        expect(await signIn(m.email, { email_verified: value })).toBe('email_unverified');
        expect(await linksOf(m.id)).toBe(0);
        expect(mockJar.get(sessionCookieName())).toBeUndefined();
    });

    it('an existing link is matched by subject and does not need the claim', async () => {
        const m = await member();
        expect(await signIn(m.email)).toBeNull();
        expect(await signIn(m.email, { email_verified: undefined })).toBeNull();
    });

    it.each([
        ['another audience', { aud: 'other-client' }],
        ['several audiences and no authorized party', { aud: [CLIENT_ID, 'other'] }],
        ['another authorized party', { aud: [CLIENT_ID, 'other'], azp: 'other' }],
        ['another issuer', { iss: 'https://elsewhere.example.com' }],
        ['an expiry in the past', { exp: Math.floor(Date.now() / 1000) - 3600 }],
        ['no expiry', { exp: undefined }],
        ['another nonce', { nonce: 'not-this-flow' }],
    ])('refuses an ID token with %s', async (_n, claims) => {
        const m = await member();
        expect(await signIn(m.email, claims)).toBe('claims_error');
        expect(await linksOf(m.id)).toBe(0);
    });

    it('refuses a discovery document that names a different issuer', async () => {
        const m = await member();
        expect(await signIn(m.email, {}, 'https://elsewhere.example.com')).toBe('discovery_error');
        expect(await linksOf(m.id)).toBe(0);
    });

    // ── What the farm's word is good for ────────────────────────────────

    const userOf = (email: string) =>
        prisma.user.findFirstOrThrow({
            where: { emailHash: hashForLookup(email) },
            select: { id: true, emailVerified: true },
        });
    const newcomer = (at = domain) => `new-${randomUUID().slice(0, 8)}@${at}`;

    it('provisions a newcomer in a proved domain, without calling the address verified', async () => {
        const email = newcomer();
        expect(await signIn(email)).toBeNull();
        expect((await userOf(email)).emailVerified).toBeNull();
    });

    it('neither provisions nor links in a domain the farm lists and has not proved', async () => {
        const email = newcomer(unproved);
        expect(await signIn(email)).toBe('domain_unverified');
        expect(await prisma.user.count({ where: { emailHash: hashForLookup(email) } })).toBe(0);

        const m = await member();
        const moved = newcomer(unproved);
        await prisma.user.update({ where: { id: m.id }, data: { email: moved, emailHash: hashForLookup(moved) } });
        expect(await signIn(moved)).toBe('domain_unverified');
        expect(await linksOf(m.id)).toBe(0);
    });

    it('leaves an unverified member unverified on a first and on a later sign-in', async () => {
        const m = await member();
        await prisma.user.update({ where: { id: m.id }, data: { emailVerified: null } });
        expect(await signIn(m.email)).toBeNull();
        expect(await signIn(m.email)).toBeNull();
        expect((await userOf(m.email)).emailVerified).toBeNull();
    });

    it('the first real proof of the address retires what the farm provider opened', async () => {
        const email = newcomer();
        await signIn(email);
        const { id } = await userOf(email);
        await prisma.passkeyCredential.create({
            data: { userId: id, credentialId: `c-${randomUUID()}`, publicKey: Buffer.from('k'), deviceType: 'singleDevice' },
        });
        await prisma.user.update({ where: { id }, data: { acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION } });

        await markEmailVerifiedByIdp(id);

        expect(await prisma.passkeyCredential.count({ where: { userId: id } })).toBe(0);
        expect(await prisma.userSession.count({ where: { userId: id, revokedAt: null } })).toBe(0);
        const after = await prisma.user.findUniqueOrThrow({ where: { id } });
        expect(after.emailVerified).not.toBeNull();
        expect(after.acceptedTermsAt).toBeNull();
    });

    // ── How long the session it opened lives ────────────────────────────

    const noParams = { params: Promise.resolve({}) };

    /** Signs in, and takes a phone's token pair from the same session. */
    async function openSession() {
        const email = newcomer();
        expect(await signIn(email)).toBeNull();
        const cookie = mockJar.get(sessionCookieName()) ?? '';
        const res = await issueTokens(
            new NextRequest('http://localhost:3000/api/auth/token', {
                method: 'POST',
                headers: { cookie: `${sessionCookieName()}=${cookie}` },
            }),
            noParams,
        );
        expect(res.status).toBe(200);
        const pair = (await res.json()) as { accessToken: string; refreshToken: string };
        mockJar.clear();
        return { userId: (await userOf(email)).id, cookie, ...pair };
    }

    async function joinAnotherFarm(userId: string) {
        const other = await prisma.tenant.create({
            data: { name: 'Other', slug: `other-${randomUUID().slice(0, 8)}` },
        });
        await prisma.tenantMembership.create({
            data: { tenantId: other.id, userId, role: 'READER', status: 'ACTIVE' },
        });
    }

    async function cookieError(cookie: string) {
        const token = await decode({ token: cookie, secret: env.AUTH_SECRET ?? '' });
        const jwt = authOptions.callbacks?.jwt;
        if (!token || !jwt) throw new Error('no session to read');
        const next = await jwt({ token } as Parameters<typeof jwt>[0]);
        return next.error ?? null;
    }
    async function bearerUser(accessToken: string) {
        mockAuthorization = `Bearer ${accessToken}`;
        return (await auth())?.user.id ?? null;
    }
    const refresh = async (refreshToken: string) =>
        refreshTokens(
            new NextRequest('http://localhost:3000/api/auth/token/refresh', {
                method: 'POST',
                body: JSON.stringify({ refreshToken }),
            }),
            noParams,
        );

    it('control: while the farm is all the person reaches, cookie, bearer and refresh work', async () => {
        const s = await openSession();
        expect(await cookieError(s.cookie)).toBeNull();
        expect(await bearerUser(s.accessToken)).toBe(s.userId);
        expect((await refresh(s.refreshToken)).status).toBe(200);
    });

    it.each(['cookie', 'bearer', 'refresh'])('ends the session once the person joins another farm: %s first', async (via) => {
        const s = await openSession();
        await joinAnotherFarm(s.userId);
        if (via === 'cookie') expect(await cookieError(s.cookie)).toBe('SessionRevoked');
        if (via === 'bearer') expect(await bearerUser(s.accessToken)).toBeNull();
        if (via === 'refresh') expect((await refresh(s.refreshToken)).status).toBe(401);
        expect(
            await prisma.userSession.findMany({
                where: { userId: s.userId },
                select: { ssoTenantId: true, revokedReason: true },
            }),
        ).toEqual([{ ssoTenantId: farm.id, revokedReason: 'policy:sso-multi_tenant_account' }]);
    });

    it('does not end a session the person opened with their own method', async () => {
        const s = await openSession();
        const own = await recordNewSession({
            userId: s.userId, tenantId: farm.id, expiresAt: new Date(Date.now() + 3_600_000),
        });
        await joinAnotherFarm(s.userId);
        const { verifyAndTouchSession } = await import('@/lib/security/session-tracker');
        expect((await verifyAndTouchSession(own.sessionId)).revoked).toBe(false);
    });

    it('may not add a passkey or change the password; the same person by another method may', async () => {
        const s = await openSession();
        mockAuthorization = `Bearer ${s.accessToken}`;
        const post = (path: string, body: unknown = {}) =>
            new NextRequest(`http://localhost:3000${path}`, { method: 'POST', body: JSON.stringify(body) });
        const passwords = { currentPassword: 'not-the-one-1', newPassword: 'a-long-new-phrase-42' }; // pragma: allowlist secret - a test phrase
        const calls = async () => {
            const out = [];
            for (const res of [
                await passkeyOptions(post('/api/account/passkeys/options'), noParams),
                await addPasskey(post('/api/account/passkeys'), noParams),
                await changePassword(post('/api/auth/change-password', passwords), noParams),
            ]) {
                const error = (await res.json()).error;
                out.push(error?.code ?? res.status);
            }
            return out;
        };
        expect(await calls()).toEqual(Array(3).fill('SSO_SESSION_NOT_ALLOWED'));

        await prisma.userSession.updateMany({ where: { userId: s.userId }, data: { ssoTenantId: null } });
        // Each now gets as far as its own answer: options, an unreadable passkey
        // response, an account with no password to change.
        expect(await calls()).toEqual([200, 'PASSKEY_RESPONSE_INVALID', 400]);
    });
});
