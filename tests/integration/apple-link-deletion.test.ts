/**
 * Deleting an account ends its Sign in with Apple link (#3881), through the real
 * route, against a real database. Only Apple is replaced. The properties:
 *
 *   · the deletion is recorded whatever Apple does, and an older phone that sends
 *     no body has it recorded as before;
 *   · a code ends the link of ITS OWN Apple ID or nothing;
 *   · a token is stored only while Apple has not confirmed, encrypted, and for a
 *     bounded number of tries, and never reaches a log line;
 *   · a cancelled deletion keeps its link.
 */
jest.mock('@/lib/auth/app-base-url', () => ({ getAppBaseUrl: () => 'https://app.agrent.test' }));
const session = { userId: '' };
jest.mock('@/auth', () => ({ auth: async () => ({ user: { id: session.userId, userSessionId: 's-3881' } }) }));

const keys: { set?: (...a: unknown[]) => unknown } = {};
jest.mock('jose', () => ({
    ...jest.requireActual('jose'),
    createRemoteJWKSet: () => (...args: unknown[]) => keys.set!(...args),
}));
const logged: unknown[] = [];
jest.mock('@/lib/observability/logger', () => {
    const real = jest.requireActual('@/lib/observability/logger');
    const note = (...a: unknown[]) => { logged.push(a); };
    return { ...real, logger: { ...real.logger, info: note, warn: note, error: note, debug: note } };
});

import { generateKeyPairSync, randomUUID } from 'node:crypto';

import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { SignJWT, createLocalJWKSet, decodeJwt, exportJWK, generateKeyPair } from 'jose';
import { NextRequest } from 'next/server';

import { DELETE, GET, POST } from '@/app/api/account/deletion/route';
import { runAccountErasureSweep } from '@/app-layer/jobs/account-erasure-sweep';
import { eraseAccount } from '@/app-layer/usecases/account-erasure';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';
import { MAX_ATTEMPTS, retryAppleLinks } from '@/app-layer/usecases/apple-link';
import { answerConnectCallback, launchConnect } from '@/app-layer/usecases/sign-in-methods';
import { hashForLookup } from '@/lib/security/encryption';

import { DB_AVAILABLE, DB_URL } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const ENV: Record<string, string> = {
    AUTH_SECRET: 'test-secret-for-apple-link-0123456789', // pragma: allowlist secret -- made-up value for this test
    NEXTAUTH_URL: 'https://app.agrent.test',
    APPLE_BUNDLE_ID: 'bg.agrent.app.test',
    APPLE_SERVICES_ID: 'bg.agrent.web.test',
    APPLE_TEAM_ID: 'TEAM',
    APPLE_KEY_ID: 'KEY',
    APPLE_PRIVATE_KEY: generateKeyPairSync('ec', { namedCurve: 'P-256' })
        .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
};
const REFRESH = 'made-up-refresh-value';
const users: string[] = [];
let signer: Awaited<ReturnType<typeof generateKeyPair>>['privateKey'];

/** A person with an Apple identity, signed in for the route. */
async function person(sub: string | null = `sub-3881-${randomUUID()}`) {
    const userId = `u-3881-${randomUUID()}`;
    const email = `${userId}@example.test`;
    users.push(userId);
    await prisma.user.create({ data: { id: userId, email, emailHash: hashForLookup(email), emailVerified: new Date() } });
    if (sub) await prisma.account.create({ data: { userId, type: 'oauth', provider: 'apple', providerAccountId: sub } });
    session.userId = userId;
    return { userId, sub: sub ?? '' };
}

type Revoke = 'ok' | 'down' | 'refuses' | 'throws';
/** Apple's two addresses, answering for one identity. */
function apple(sub: string, revoke: Revoke | Revoke[] = 'ok') {
    const calls: { url: string; body: URLSearchParams }[] = [];
    const plan = Array.isArray(revoke) ? [...revoke] : null;
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
        const body = new URLSearchParams(String((init as RequestInit).body));
        calls.push({ url: String(url), body });
        if (String(url).endsWith('/auth/token')) {
            const idToken = await new SignJWT({ nonce: body.get('code')!.replace(/^nonce:/, '') })
                .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
                .setIssuer('https://appleid.apple.com').setAudience(body.get('client_id')!)
                .setSubject(sub).setIssuedAt().setExpirationTime('5m').sign(signer);
            return Response.json({ access_token: 'a', refresh_token: REFRESH, id_token: idToken });
        }
        const answer = plan ? plan.shift() ?? 'ok' : (revoke as Revoke);
        if (answer === 'throws') throw new Error(`could not send ${REFRESH}`);
        if (answer === 'down') return new Response('busy', { status: 503 });
        if (answer === 'refuses') return Response.json({ error: 'invalid_client' }, { status: 400 });
        return new Response(null, { status: 200 });
    });
    return { calls, to: (path: string) => calls.filter((c) => c.url === `https://appleid.apple.com/auth/${path}`) };
}

const params = () => ({ params: Promise.resolve({}) }) as never;
const URL_ = 'https://app.agrent.test/api/account/deletion';
async function ask(body?: unknown) {
    const init = body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) };
    const res = await POST(new NextRequest(URL_, { method: 'POST', ...init }), params());
    return { status: res.status, body: await res.json() };
}
const isPending = async (userId: string) =>
    (await prisma.user.findUniqueOrThrow({ where: { id: userId } })).deletionRequestedAt !== null;
const stored = (userId: string) => prisma.appleLinkRevocation.findUnique({ where: { userId } });
const CODE = { appleAuthorizationCode: 'made-up-code' };

describeFn('deleting an account ends its Apple link (#3881)', () => {
    const before: Record<string, string | undefined> = {};
    beforeAll(async () => {
        const pair = await generateKeyPair('RS256', { extractable: true });
        signer = pair.privateKey;
        keys.set = createLocalJWKSet({
            keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256' }],
        }) as unknown as typeof keys.set;
        for (const k of Object.keys(ENV)) before[k] = process.env[k];
    });
    beforeEach(async () => {
        Object.assign(process.env, ENV);
        logged.length = 0;
        await prisma.appleLinkRevocation.deleteMany({});
    });
    afterEach(() => {
        jest.restoreAllMocks();
        const text = JSON.stringify(logged);
        for (const secret of [REFRESH, 'made-up-code', 'sub-3881-', '@example.test', 'PRIVATE KEY']) {
            expect(text).not.toContain(secret);
        }
    });
    afterAll(async () => {
        for (const [k, v] of Object.entries(before)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        await prisma.user.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    });

    describe('from the phone', () => {
        it('ends the link as the app’s own client, and stores nothing', async () => {
            const me = await person();
            const server = apple(me.sub);
            const res = await GET(new NextRequest(URL_), params());
            expect(await res.json()).toEqual({ appleLink: { connected: true, canEndInApp: true, canEndOnWeb: true } });

            const done = await ask(CODE);
            expect(done).toMatchObject({ status: 200, body: { requested: true, appleLink: 'ended', appleConfirmUrl: null } });
            expect(await isPending(me.userId)).toBe(true);
            expect(await stored(me.userId)).toBeNull();

            const [exchange] = server.to('token');
            expect(exchange.body.get('code')).toBe(CODE.appleAuthorizationCode);
            expect(exchange.body.get('client_id')).toBe(ENV.APPLE_BUNDLE_ID);
            expect(decodeJwt(exchange.body.get('client_secret')!).sub).toBe(ENV.APPLE_BUNDLE_ID);
            // Apple wants one only where the request for the code had one.
            expect(exchange.body.has('redirect_uri')).toBe(false);
            const [revoke] = server.to('revoke');
            expect(revoke.body.get('client_id')).toBe(ENV.APPLE_BUNDLE_ID);
            expect(revoke.body.get('token')).toBe(REFRESH);
            expect(revoke.body.get('token_type_hint')).toBe('refresh_token');
        });

        it.each([
            ['no body', undefined],
            ['an empty object', {}],
            ['something that is not JSON', '{oops'],
            ['a value of the wrong kind', { appleAuthorizationCode: 7, appleConfirmOnWeb: 'yes' }],
            ['a list', []],
        ])('records the deletion of an older phone: %s', async (_name, body) => {
            const me = await person();
            const server = apple(me.sub);
            const done = await ask(body);
            expect(done).toMatchObject({
                status: 200, body: { requested: true, alreadyRequested: false, appleLink: 'by_hand', appleConfirmUrl: null },
            });
            expect(await isPending(me.userId)).toBe(true);
            expect(server.calls).toHaveLength(0);
        });

        it('one bad field does not lose the code', async () => {
            const me = await person();
            apple(me.sub);
            expect((await ask({ ...CODE, appleConfirmOnWeb: 'yes' })).body.appleLink).toBe('ended');
        });

        it('ends nothing for another Apple ID', async () => {
            const me = await person();
            const server = apple('sub-3881-somebody-else');
            expect((await ask(CODE)).body.appleLink).toBe('by_hand');
            expect(server.to('token')).toHaveLength(1);
            expect(server.to('revoke')).toHaveLength(0);
            expect(await stored(me.userId)).toBeNull();
        });

        it('asks nobody for a person without an Apple sign-in', async () => {
            await person(null);
            const server = apple('x');
            expect((await ask(CODE)).body.appleLink).toBe('not_connected');
            expect(server.calls).toHaveLength(0);
        });

        it.each(['APPLE_BUNDLE_ID', 'APPLE_KEY_ID', 'APPLE_TEAM_ID', 'APPLE_PRIVATE_KEY'])(
            'without %s everything is as before', async (missing) => {
                const me = await person();
                delete process.env[missing];
                const server = apple(me.sub);
                const res = await GET(new NextRequest(URL_), params());
                expect((await res.json()).appleLink.canEndInApp).toBe(false);
                expect(await ask(CODE)).toMatchObject({ status: 200, body: { requested: true, appleLink: 'by_hand' } });
                expect(await isPending(me.userId)).toBe(true);
                expect(server.calls).toHaveLength(0);
            },
        );

        it('a second request with a new code ends a link made anew', async () => {
            const me = await person();
            apple(me.sub);
            await ask();
            expect((await ask(CODE)).body).toMatchObject({ alreadyRequested: true, appleLink: 'ended' });
        });
    });

    describe('when Apple does not confirm', () => {
        it.each(['down', 'refuses', 'throws'] as const)(
            'the deletion stands, and the token is kept encrypted: %s', async (how) => {
                const me = await person();
                apple(me.sub, how);
                expect(await ask(CODE)).toMatchObject({ status: 200, body: { requested: true, appleLink: 'retrying' } });
                expect(await isPending(me.userId)).toBe(true);
                const row = await stored(me.userId);
                expect(row).toMatchObject({ clientId: ENV.APPLE_BUNDLE_ID, attempts: 1 });
                expect(row!.refreshTokenEncrypted).toMatch(/^v1:/);
                expect(row!.refreshTokenEncrypted).not.toContain(REFRESH);
            },
        );

        it('the daily sweep ends it, once', async () => {
            const me = await person();
            const server = apple(me.sub, ['down', 'ok']);
            await ask(CODE);
            const { result } = await runAccountErasureSweep({ limit: 0 });
            expect(result.details).toMatchObject({ appleLinks: { ended: 1, waiting: 0, gaveUp: 0 } });
            expect(server.to('revoke')[1].body.get('token')).toBe(REFRESH);
            expect(await stored(me.userId)).toBeNull();
            await retryAppleLinks();
            expect(server.to('revoke')).toHaveLength(2);
        });

        it('stops after the last try and keeps no token', async () => {
            const me = await person();
            const server = apple(me.sub, 'down');
            await ask(CODE);
            const runs = [];
            for (let i = 0; i < MAX_ATTEMPTS + 2; i += 1) runs.push(await retryAppleLinks());
            expect(server.to('revoke')).toHaveLength(MAX_ATTEMPTS);
            expect(runs[MAX_ATTEMPTS - 3]).toEqual({ ended: 0, waiting: 1, gaveUp: 0 });
            expect(runs[MAX_ATTEMPTS - 2]).toEqual({ ended: 0, waiting: 0, gaveUp: 1 });
            expect(await stored(me.userId)).toBeNull();
            expect(await isPending(me.userId)).toBe(true);
        });

        it('a token that cannot be read is dropped too, never asked for ever', async () => {
            const me = await person();
            const server = apple(me.sub, 'down');
            await ask(CODE);
            await prisma.appleLinkRevocation.update({
                where: { userId: me.userId }, data: { refreshTokenEncrypted: 'v1:broken' },
            });
            for (let i = 0; i < MAX_ATTEMPTS; i += 1) await retryAppleLinks();
            expect(server.to('revoke')).toHaveLength(1);
            expect(await stored(me.userId)).toBeNull();
        });

        it('a cancelled deletion keeps its link', async () => {
            const me = await person();
            const server = apple(me.sub, ['down', 'ok']);
            await ask(CODE);
            const res = await DELETE(new NextRequest(URL_, { method: 'DELETE' }), params());
            expect(res.status).toBe(200);
            await retryAppleLinks();
            expect(server.to('revoke')).toHaveLength(1);
            expect(await stored(me.userId)).toBeNull();
        });

        // A cancel that lands while Apple is still being asked writes nothing the
        // first try can see, and a restored backup can bring a row back.
        it('a row left behind by a cancelled deletion ends nothing', async () => {
            const me = await person();
            const server = apple(me.sub, ['down', 'ok']);
            await ask(CODE);
            await prisma.user.update({ where: { id: me.userId }, data: { deletionRequestedAt: null } });
            expect(await retryAppleLinks()).toEqual({ ended: 0, waiting: 0, gaveUp: 0 });
            expect(server.to('revoke')).toHaveLength(1);
            expect(await stored(me.userId)).toBeNull();
        });

        it('is never exported, and goes with the account', async () => {
            const me = await person();
            apple(me.sub, 'down');
            await ask(CODE);
            const row = await stored(me.userId);
            const copy = JSON.stringify(await exportPersonalData(me.userId));
            expect(copy).not.toContain(row!.refreshTokenEncrypted);
            expect(copy).not.toContain('AppleLinkRevocation');
            await prisma.user.update({
                where: { id: me.userId }, data: { deletionRequestedAt: new Date(Date.now() - 31 * 86_400_000) },
            });
            expect((await eraseAccount(me.userId)).applied).toBe(true);
            expect(await stored(me.userId)).toBeNull();
        });
    });

    describe('from the website', () => {
        async function toApple() {
            const { body } = await ask({ appleConfirmOnWeb: true });
            const ticket = new URL(body.appleConfirmUrl, 'https://app.agrent.test').searchParams.get('ticket')!;
            const opened = (await launchConnect(ticket))!;
            const q = new URL(opened.authorizeUrl).searchParams;
            return {
                body, ticket,
                back: (over: Partial<Parameters<typeof answerConnectCallback>[0]> = {}) =>
                    answerConnectCallback({
                        provider: 'apple', state: q.get('state')!, code: `nonce:${q.get('nonce')}`,
                        providerError: null, browserSecret: opened.browserSecret, ...over,
                    }),
            };
        }

        it('records the deletion first, then ends the link as the website’s client', async () => {
            const me = await person();
            const server = apple(me.sub);
            const web = await toApple();
            expect(web.body).toMatchObject({ requested: true, appleLink: 'by_hand' });
            expect(web.body.appleConfirmUrl).toMatch(/^\/api\/auth\/connect\/launch\?ticket=/);
            expect(await isPending(me.userId)).toBe(true);
            // One opening only.
            expect(await launchConnect(web.ticket)).toBeNull();

            expect(await web.back()).toEqual({
                redirectUri: null, result: { appleLink: 'ended', erasesAt: web.body.erasesAt },
            });
            expect(server.to('token')[0].body.get('redirect_uri')).toBe('https://app.agrent.test/api/auth/callback/apple');
            const [revoke] = server.to('revoke');
            expect(revoke.body.get('client_id')).toBe(ENV.APPLE_SERVICES_ID);
            expect(decodeJwt(revoke.body.get('client_secret')!).sub).toBe(ENV.APPLE_SERVICES_ID);
            expect(await stored(me.userId)).toBeNull();
            // Spent, and it attached and signed in nobody.
            expect(await web.back()).toEqual({ redirectUri: null, result: { error: 'expired' } });
            expect(server.to('revoke')).toHaveLength(1);
        });

        it('says by hand when the person refuses at Apple, and only to the browser that asked', async () => {
            const me = await person();
            const server = apple(me.sub);
            const web = await toApple();
            expect(await web.back({ browserSecret: 'another-browser' })).toEqual({
                redirectUri: null, result: { error: 'failed' },
            });
            expect(await web.back({ code: null, providerError: 'user_cancelled_authorize' })).toMatchObject({
                result: { appleLink: 'by_hand' },
            });
            expect(server.calls).toHaveLength(0);
            expect(await isPending(me.userId)).toBe(true);
        });

        it('ends nothing for another Apple ID', async () => {
            await person();
            const server = apple('sub-3881-somebody-else');
            expect(await (await toApple()).back()).toMatchObject({ result: { appleLink: 'by_hand' } });
            expect(server.to('revoke')).toHaveLength(0);
        });

        it('ends nothing once the deletion is cancelled', async () => {
            const me = await person();
            const server = apple(me.sub);
            const web = await toApple();
            await DELETE(new NextRequest(URL_, { method: 'DELETE' }), params());
            expect(await web.back()).toEqual({ redirectUri: null, result: { error: 'expired' } });
            expect(server.calls).toHaveLength(0);
        });

        it('without the Services ID there is no last step', async () => {
            await person();
            delete process.env.APPLE_SERVICES_ID;
            expect((await ask({ appleConfirmOnWeb: true })).body).toMatchObject({
                requested: true, appleLink: 'by_hand', appleConfirmUrl: null,
            });
        });
    });
});
