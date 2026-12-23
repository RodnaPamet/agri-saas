/**
 * A farm's SAML provider signs somebody in: the real routes, the real
 * library and a real database, with responses signed here by a key made for
 * this run. Nothing about the library is mocked, because a mock is how a
 * configuration it refuses to start with went unnoticed.
 *
 * Tenant SSO is OFF in production; the flag is on in this file because these
 * are the rules that have to hold before it is turned on.
 */
jest.mock('@/lib/auth/tenant-sso-availability', () => ({
    isTenantSsoEnabled: async () => true,
    assertTenantSsoEnabled: async () => undefined,
}));

const mockJar = new Map<string, string>();
jest.mock('next/headers', () => ({
    cookies: async () => ({
        get: (name: string) => (mockJar.has(name) ? { name, value: mockJar.get(name) } : undefined),
        set: (name: string, value: string) => void mockJar.set(name, value),
    }),
    headers: async () => new Headers(),
}));

// Null is what this repo's test environment has anyway; a test below hands in
// a client that behaves like the durable Redis.
let mockRedis: { set: jest.Mock } | null = null;
jest.mock('@/lib/redis', () => ({
    ...jest.requireActual('@/lib/redis'),
    getRedis: () => mockRedis,
}));

import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import { inflateRawSync } from 'zlib';
import { NextRequest, type NextResponse } from 'next/server';
import { SignedXml } from 'xml-crypto';
import { DB_AVAILABLE } from './db-helper';
import prisma from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';
import { SSO_FLOW_COOKIE } from '@/lib/security/sso-flow-binding';
import { sessionCookieName } from '@/lib/auth/sso-session';
import { GET as samlStart } from '@/app/api/auth/sso/saml/start/route';
import { POST as samlCallback } from '@/app/api/auth/sso/saml/callback/route';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const IDP = 'https://idp.example.com/saml';

/** A self-signed pair, both PEM blocks on stdout and nothing on disk. */
function makeIdpKey() {
    const out = execFileSync(
        'openssl',
        ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=idp.example.com', '-keyout', '-', '-out', '-'],
        { stdio: ['ignore', 'pipe', 'ignore'] },
    ).toString();
    const block = (label: string) =>
        new RegExp(`-----BEGIN ${label}-----[\\s\\S]+?-----END ${label}-----`).exec(out)?.[0] ?? '';
    return { pem: block('PRIVATE KEY'), cert: block('CERTIFICATE') };
}

describeFn('sign-in through a farm SAML provider', () => {
    const run = randomUUID().slice(0, 8);
    const domain = `farm-${run}.example.com`;
    const idp = makeIdpKey();
    let farm: { id: string; slug: string };
    let providerId: string;
    let email: string;

    beforeAll(async () => {
        farm = await prisma.tenant.create({
            data: { name: `SAML ${run}`, slug: `saml-${run}` },
            select: { id: true, slug: true },
        });
        providerId = (
            await prisma.tenantIdentityProvider.create({
                data: {
                    tenantId: farm.id,
                    type: 'SAML',
                    name: 'IdP',
                    isEnabled: true,
                    emailDomains: [domain],
                    verifiedDomains: [domain],
                    configJson: { entityId: IDP, ssoUrl: `${IDP}/sso`, certificate: idp.cert },
                },
            })
        ).id;
        email = `m-${run}@${domain}`;
        const user = await prisma.user.create({
            data: { email, emailHash: hashForLookup(email), name: 'M', emailVerified: new Date() },
        });
        await prisma.tenantMembership.create({
            data: { tenantId: farm.id, userId: user.id, role: 'READER', status: 'ACTIVE' },
        });
    });

    beforeEach(() => {
        mockJar.clear();
        mockRedis = null;
    });

    /** Presses "sign in": returns what this browser sent to the provider. */
    async function start() {
        const res = await samlStart(
            new NextRequest(
                `http://localhost:3000/api/auth/sso/saml/start?tenant=${farm.slug}&provider=${providerId}`,
            ),
            { params: Promise.resolve({}) },
        );
        const url = new URL(res.headers.get('location') ?? '');
        const xml = inflateRawSync(
            Buffer.from(url.searchParams.get('SAMLRequest') ?? '', 'base64'),
        ).toString();
        const attr = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(xml)?.[1] ?? '';
        return {
            requestId: attr('ID'),
            acs: attr('AssertionConsumerServiceURL'),
            sp: />([^<]+)<\/saml:Issuer>/.exec(xml)?.[1] ?? '',
            relayState: url.searchParams.get('RelayState') ?? '',
            cookie: (res as NextResponse).cookies.get(SSO_FLOW_COOKIE)?.value ?? '',
        };
    }
    type Flow = Awaited<ReturnType<typeof start>>;

    function respond(
        flow: Flow,
        over: { audience?: string; inResponseTo?: string; destination?: string; signed?: boolean } = {},
    ): string {
        const at = (ms: number) => new Date(Date.now() + ms).toISOString();
        const irt = over.inResponseTo ?? flow.requestId;
        const id = `_${randomUUID()}`;
        const xml =
            `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion"` +
            ` ID="${id}" Version="2.0" IssueInstant="${at(0)}" Destination="${over.destination ?? flow.acs}" InResponseTo="${irt}">` +
            `<saml:Issuer>${IDP}</saml:Issuer>` +
            `<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>` +
            `<saml:Assertion ID="_${randomUUID()}" Version="2.0" IssueInstant="${at(0)}">` +
            `<saml:Issuer>${IDP}</saml:Issuer>` +
            `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${email}</saml:NameID>` +
            `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">` +
            `<saml:SubjectConfirmationData NotOnOrAfter="${at(300_000)}" Recipient="${flow.acs}" InResponseTo="${irt}"/>` +
            `</saml:SubjectConfirmation></saml:Subject>` +
            `<saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}">` +
            `<saml:AudienceRestriction><saml:Audience>${over.audience ?? flow.sp}</saml:Audience></saml:AudienceRestriction></saml:Conditions>` +
            `<saml:AuthnStatement AuthnInstant="${at(0)}"><saml:AuthnContext>` +
            `<saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef>` +
            `</saml:AuthnContext></saml:AuthnStatement></saml:Assertion></samlp:Response>`;
        if (over.signed === false) return Buffer.from(xml).toString('base64');
        const sig = new SignedXml({
            privateKey: idp.pem,
            signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
            canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
        });
        sig.addReference({
            xpath: "/*[local-name(.)='Response']",
            transforms: [
                'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
                'http://www.w3.org/2001/10/xml-exc-c14n#',
            ],
            digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
        });
        sig.computeSignature(xml, {
            location: { reference: "/*[local-name(.)='Response']/*[local-name(.)='Issuer']", action: 'after' },
        });
        return Buffer.from(sig.getSignedXml()).toString('base64');
    }

    /** The provider's page posts the response back, in the browser holding `flow`. */
    async function post(flow: Flow, samlResponse: string) {
        mockJar.clear();
        mockJar.set(SSO_FLOW_COOKIE, flow.cookie);
        const body = new FormData();
        body.set('SAMLResponse', samlResponse);
        body.set('RelayState', flow.relayState);
        const res = await samlCallback(
            new NextRequest('http://localhost:3000/api/auth/sso/saml/callback', { method: 'POST', body }),
        );
        return {
            status: res.status,
            error: new URL(res.headers.get('location') ?? '').searchParams.get('error'),
            signedIn: mockJar.has(sessionCookieName()),
        };
    }

    const refused = { status: 303, error: 'validation_failed', signedIn: false };
    const accepted = { status: 303, error: null, signedIn: true };

    it('control: a signed answer to the request this browser sent signs the member in', async () => {
        const flow = await start();
        expect(flow.requestId).not.toBe('');
        expect(await post(flow, respond(flow))).toEqual(accepted);
    });

    it('refuses a response that is not signed', async () => {
        const flow = await start();
        expect(await post(flow, respond(flow, { signed: false }))).toEqual(refused);
    });

    it('refuses an assertion for another audience', async () => {
        const flow = await start();
        expect(await post(flow, respond(flow, { audience: `${flow.sp}-other` }))).toEqual(refused);
    });

    it('refuses a response addressed to another endpoint', async () => {
        const flow = await start();
        expect(
            await post(flow, respond(flow, { destination: 'https://other.example.com/acs' })),
        ).toEqual(refused);
    });

    it('refuses a valid response to a request another browser sent', async () => {
        const theirs = await start();
        const captured = respond(theirs);
        const mine = await start();
        expect(await post(mine, captured)).toEqual(refused);
        // The same bytes are good in the browser that asked.
        expect(await post(theirs, captured)).toEqual(accepted);
    });

    it('accepts one response once, even with its own flow cookie presented again', async () => {
        const flow = await start();
        const response = respond(flow);
        expect(await post(flow, response)).toEqual(accepted);
        expect(await post(flow, response)).toEqual(refused);
    });

    it('remembers used assertions in Redis, per provider, and refuses when it cannot', async () => {
        const kept = new Set<string>();
        const set = jest.fn(async (key: string) => {
            if (kept.has(key)) return null;
            kept.add(key);
            return 'OK';
        });
        mockRedis = { set };
        const flow = await start();
        const response = respond(flow);
        expect(await post(flow, response)).toEqual(accepted);
        expect(await post(flow, response)).toEqual(refused);
        const [key, , unit, ttl, mode] = set.mock.calls[0] as unknown[];
        expect(String(key)).toContain(providerId);
        expect([unit, mode]).toEqual(['PX', 'NX']);
        expect(Number(ttl)).toBeGreaterThan(200_000);

        mockRedis = { set: jest.fn().mockRejectedValue(new Error('down')) };
        const next = await start();
        expect(await post(next, respond(next))).toEqual(refused);
    });
});
