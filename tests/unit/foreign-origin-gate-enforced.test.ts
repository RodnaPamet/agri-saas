/* eslint-disable @typescript-eslint/no-explicit-any -- test mocks mirroring
 * runtime contracts; the codebase's standard file-level disable. */
/**
 * A cookie-authenticated API write is accepted from our own pages only.
 *
 * Runs the real middleware. Every refusal is paired with the same request
 * differing in ONE header and accepted, so a refusal for another reason (role,
 * tenant, no session) cannot pass for this one.
 */
import { NextRequest } from 'next/server';

jest.mock('../../src/lib/rate-limit/authRateLimit', () => ({
    ...jest.requireActual('../../src/lib/rate-limit/authRateLimit'),
    checkAuthRateLimit: jest.fn().mockResolvedValue({ ok: true }),
}));
const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: any[]) => getToken(...a) }));

import middleware from '../../src/middleware';
import { isForeignCookieWrite } from '../../src/lib/security/foreign-origin';

const HOST = 'app.farm.test';
const NEIGHBOUR = 'https://other.farm.test';
const WRITE = '/api/t/acme-corp/tasks';

beforeEach(() => {
    getToken.mockReset().mockResolvedValue({
        userId: 'u', sub: 'u', tenantId: 't', role: 'ADMIN', userSessionId: 's',
        memberships: [{ tenantId: 't', slug: 'acme-corp', role: 'ADMIN' }],
    });
});

function send(headers: Record<string, string>, { method = 'POST', path = WRITE, host = HOST } = {}) {
    return middleware(
        new NextRequest(`https://${host}${path}`, {
            method,
            headers: { host, cookie: 'next-auth.session-token=x', ...headers },
        }),
        {} as any,
    );
}
async function expectRefused(res: Response) {
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('CSRF_BLOCKED');
}
function expectAccepted(res: Response) {
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
}

describe('refused', () => {
    it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('%s from a neighbouring host', async (method) => {
        // `same-site` is what the browser reports for a neighbour, and the
        // reason `Sec-Fetch-Site` alone does not settle it.
        await expectRefused(await send({ origin: NEIGHBOUR, 'sec-fetch-site': 'same-site' }, { method }));
        expect(getToken).not.toHaveBeenCalled();
    });
    it('an opaque or unreadable origin', async () => {
        await expectRefused(await send({ origin: 'null' }));
        await expectRefused(await send({ origin: 'not a url' }));
    });
    it('a person-scoped route too', async () => {
        await expectRefused(await send({ origin: NEIGHBOUR }, { path: '/api/account/language' }));
    });
    it('our name as a prefix of another host', async () => {
        await expectRefused(await send({ origin: `https://${HOST}.example` }));
    });
});

describe('accepted', () => {
    it('our own page', async () => expectAccepted(await send({ origin: `https://${HOST}` })));
    it('our own page on the second name the app is served on', async () => {
        const host = '192-0-2-1.names.test';
        expectAccepted(await send({ origin: `https://${host}` }, { host }));
    });
    it('our own page behind a proxy that rewrites Host', async () => {
        expectAccepted(await send({ origin: 'https://public.test', 'x-forwarded-host': 'public.test' }));
    });
    it('no Origin (native client, script)', async () => expectAccepted(await send({})));
    it('a bearer client, whatever Origin it reports', async () => {
        expectAccepted(await send({ origin: NEIGHBOUR, authorization: 'Bearer x' }));
    });
    it('a read', async () => expectAccepted(await send({ origin: NEIGHBOUR }, { method: 'HEAD' })));
    it.each([
        '/api/auth/callback/apple', // Apple posts its form from its own origin
        '/api/auth/callback/credentials',
        '/api/auth/sso/saml/callback',
        '/api/public/notices',
        '/api/stripe/webhook',
    ])('the public route %s', async (path) => {
        expectAccepted(await send({ origin: NEIGHBOUR }, { path }));
    });
});

it('an origin the operator allows for CORS is not foreign', () => {
    const request = new NextRequest(`https://${HOST}${WRITE}`, {
        method: 'POST', headers: { host: HOST, cookie: 'a=b', origin: NEIGHBOUR },
    });
    expect(isForeignCookieWrite(request, { allowedOrigins: [NEIGHBOUR], allowLocalhost: false })).toBe(false);
    expect(isForeignCookieWrite(request, { allowedOrigins: [], allowLocalhost: false })).toBe(true);
});
