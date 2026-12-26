/**
 * #3798 — the second factor, the whole way through, remembered per SESSION.
 *
 * Real pieces, nothing between them doubled:
 *
 *   - the `jwt` callback, from the SIGN-IN branch (`account` + `user`), which
 *     records the `UserSession` row and computes what is owed;
 *   - the cookie, through next-auth's own `encode`/`decode` — so `iat` is
 *     re-stamped every time it is written, as it is in production;
 *   - `getServerSession` (via `auth()`), reading that cookie out of
 *     `next/headers`, which is how `getUserCtx` and `getTenantCtx` see it;
 *   - the middleware, reading the same cookie with the real `getToken`;
 *   - `verifyMfaChallenge` with a TOTP code computed here by RFC 6238.
 *
 * The clock is moved past a second between steps, and every cookie is
 * re-issued through the `jwt` callback with a newer `iat`, so nothing here
 * can pass by comparing times. Only the request headers are a double.
 */
import crypto, { randomUUID } from 'crypto';
import type { JWT } from 'next-auth/jwt';
import { NextRequest } from 'next/server';
import { encode, decode } from 'next-auth/jwt';

import { DB_AVAILABLE } from './db-helper';

jest.mock('@/lib/rate-limit/authRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/rate-limit/authRateLimit'),
    authRateLimit: () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));
jest.mock('@/lib/rate-limit/apiReadRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/rate-limit/apiReadRateLimit'),
    checkApiReadRateLimit: async () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));

// What `getServerSession` and the bearer principal read: one request's
// cookies and headers, set per step below.
const jar = new Map<string, string>();
const reqHeaders = new Map<string, string>();
jest.mock('next/headers', () => ({
    cookies: async () => ({
        getAll: () => [...jar.entries()].map(([name, value]) => ({ name, value })),
        get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
        has: (name: string) => jar.has(name),
        set: () => undefined,
        delete: () => undefined,
    }),
    headers: async () => {
        const h = new Headers([...reqHeaders.entries()]);
        if (jar.size > 0) h.set('cookie', [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; '));
        return h;
    },
}));

import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { authOptions } from '@/auth';
import middleware from '@/middleware';
import { getTenantCtx, getUserCtx } from '@/app-layer/context';
import { getTenantServerContext } from '@/lib/server/tenant-context.server';
import { REQUEST_PATHNAME_HEADER } from '@/lib/auth/guard';
import { verifyMfaChallenge } from '@/app-layer/usecases/mfa-challenge';
import { encryptTotpSecret, generateTotpSecret } from '@/lib/security/totp-crypto';
import { sessionCookieName } from '@/lib/auth/sso-session';
import { recordSecondFactor } from '@/lib/security/session-tracker';
import { POST as issueNativeToken } from '@/app/api/auth/token/route';
import { POST as registerPasskey } from '@/app/api/account/passkeys/route';
import { POST as passkeyOptions } from '@/app/api/account/passkeys/options/route';
import { TERMS_VERSION } from '@/lib/legal/terms';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

type Callbacks = NonNullable<typeof authOptions.callbacks>;
const jwtCallback = authOptions.callbacks!.jwt as NonNullable<Callbacks['jwt']>;
const NO_EVENT = {} as unknown as Parameters<typeof middleware>[1];
const SECRET = env.AUTH_SECRET!;
const ROUTE_CTX = { params: Promise.resolve({}) } as never;

const TAG = `mfsf-${randomUUID().slice(0, 8)}`;
const OPEN = `${TAG}-open`; // primary: no policy, no enrolment
const STRICT = `${TAG}-strict`; // REQUIRED
const OTHER = `${TAG}-other`; // REQUIRED, in some cases only
let userId = '';
let email = '';
const secrets = new Map<string, string>();

// ── the clock ──
// `Date` alone is faked — jose stamps `iat` with `new Date()`, which a
// `Date.now` spy does not reach — and every timer stays real, because the
// database driver needs them.
const REAL_TIMERS = [
    'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame',
    'cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate',
    'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
] as const;
function tick(seconds = 2): void {
    jest.setSystemTime(Date.now() + seconds * 1000);
}

/** RFC 6238, written here rather than imported, so the server's own is checked. */
function totpNow(base32: string): string {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let bits = '';
    for (const c of base32.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
    const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000 / 30)));
    const h = crypto.createHmac('sha1', key).update(counter).digest();
    const o = h[h.length - 1] & 0x0f;
    return (((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).toString()).padStart(6, '0');
}

async function enrol(tenantId: string): Promise<void> {
    const secret = generateTotpSecret();
    secrets.set(tenantId, secret);
    await prisma.userMfaEnrollment.create({
        data: {
            userId, tenantId, type: 'TOTP', isVerified: true, verifiedAt: new Date(),
            secretEncrypted: encryptTotpSecret(secret, SECRET),
        },
    });
}

async function join(tenantId: string, role: 'EDITOR' | 'MECHANISATOR' = 'EDITOR'): Promise<void> {
    await prisma.tenant.upsert({ where: { id: tenantId }, update: {}, create: { id: tenantId, name: tenantId, slug: tenantId } });
    await prisma.tenantMembership.create({ data: { tenantId, userId, role, status: 'ACTIVE' } });
}

async function requireCode(tenantId: string): Promise<void> {
    await prisma.tenantSecuritySettings.upsert({
        where: { tenantId }, update: { mfaPolicy: 'REQUIRED' }, create: { tenantId, mfaPolicy: 'REQUIRED' },
    });
}

/** A real sign-in: the callback's sign-in branch, then the cookie it writes. */
async function signIn(): Promise<string> {
    jar.clear();
    const token = (await jwtCallback({
        token: { sub: userId, email },
        user: { id: userId, email },
        account: { provider: 'credentials', type: 'credentials', providerAccountId: userId },
        trigger: 'signIn',
    } as never)) as Record<string, unknown>;
    const cookie = await encode({ token, secret: SECRET });
    jar.set(sessionCookieName(), cookie);
    return cookie;
}

/**
 * What the next response does to the cookie, as next-auth's session handler
 * does it: decode, run the `jwt` callback, encode — with a new `iat`.
 */
async function reissue(): Promise<Record<string, unknown>> {
    const name = sessionCookieName();
    const decoded = (await decode({ token: jar.get(name)!, secret: SECRET })) as Record<string, unknown>;
    const next = (await jwtCallback({ token: decoded } as never)) as Record<string, unknown>;
    const { iat: _i, exp: _e, jti: _j, ...rest } = next;
    jar.set(name, await encode({ token: rest, secret: SECRET }));
    const after = (await decode({ token: jar.get(name)!, secret: SECRET })) as Record<string, unknown>;
    expect(after.iat).toBeGreaterThan(decoded.iat as number); // the clock really moved
    return after;
}

async function claims(): Promise<JWT> {
    return (await decode({ token: jar.get(sessionCookieName())!, secret: SECRET })) as JWT;
}

async function edge(path: string, method = 'GET') {
    return middleware(
        new NextRequest(`http://localhost:3000${path}`, {
            method,
            headers: { cookie: `${sessionCookieName()}=${jar.get(sessionCookieName())}` },
        }),
        NO_EVENT,
    );
}

/** `MFA_REQUIRED`, or `ok`, for each of the two ctx resolvers. */
async function verdicts(slug: string): Promise<{ user: string; tenant: string }> {
    const outcome = async (fn: () => Promise<unknown>) => {
        try {
            await fn();
            return 'ok';
        } catch (err) {
            return (err as { code?: string }).code ?? String(err);
        }
    };
    return {
        user: await outcome(() => getUserCtx()),
        tenant: await outcome(() => getTenantCtx({ tenantSlug: slug })),
    };
}

async function present(tenantId: string): Promise<void> {
    const sessionId = (await claims()).userSessionId as string;
    const result = await verifyMfaChallenge(userId, tenantId, totpNow(secrets.get(tenantId)!), 4);
    expect(result.success).toBe(true);
    // What the challenge route does next, on #3766.
    expect(await recordSecondFactor({ sessionId, userId, enrollmentId: result.enrollmentId! })).toBe(true);
}

/** The ported form of recordSecondFactorPresented: record a farm's enrolment for a session. */
async function recordSecondFactorPresented(input: { userSessionId: string; userId: string; tenantId: string }): Promise<boolean> {
    const e = await prisma.userMfaEnrollment.findUnique({
        where: { userId_tenantId_type: { userId: input.userId, tenantId: input.tenantId, type: 'TOTP' } },
        select: { id: true },
    });
    return e ? recordSecondFactor({ sessionId: input.userSessionId, userId: input.userId, enrollmentId: e.id }) : false;
}

describeFn('the second factor is remembered per session, end to end (#3798)', () => {
    beforeAll(() => {
        jest.useFakeTimers({ doNotFake: [...REAL_TIMERS], now: new Date() });
    });
    afterAll(() => {
        jest.useRealTimers();
    });

    beforeEach(async () => {
        jar.clear();
        reqHeaders.clear();
        const now = new Date();
        email = `${TAG}-${randomUUID().slice(0, 6)}@example.test`;
        userId = (await prisma.user.create({
            data: {
                email,
                name: 'Two farms',
                acceptedTermsAt: now, acceptedTermsVersion: TERMS_VERSION, accessGrantedAt: now, ageConfirmedAt: now,
            },
            select: { id: true },
        })).id;
        // The oldest membership, so the primary. EDITOR, because these farms
        // are shared by every case and the last-OWNER trigger would refuse
        // the cleanup of a sole owner.
        await join(OPEN);
        await join(STRICT);
        await requireCode(STRICT);
        await enrol(STRICT);
    }, 60_000);

    afterEach(async () => {
        await prisma.userMfaEnrollment.deleteMany({ where: { userId } });
        await prisma.userSession.deleteMany({ where: { userId } });
        await prisma.tenantMembership.deleteMany({ where: { userId } });
        await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: { in: [OPEN, STRICT, OTHER] } } });
    });

    it('one owing farm that is NOT the primary: held from the first cookie, released by its code', async () => {
        await signIn();
        // The FIRST cookie already names the owing farm.
        expect(await claims()).toMatchObject({
            tenantSlug: OPEN, // the primary is NOT the farm that owes
            mfaPending: true, mfaPendingTenantIds: [STRICT],
        });
        expect(await verdicts(STRICT)).toEqual({ user: 'MFA_REQUIRED', tenant: 'MFA_REQUIRED' });

        const held = await edge('/account/security');
        const to = new URL(held.headers.get('location')!);
        expect(`${to.pathname}${to.search}`).toBe(`/t/${STRICT}/auth/mfa?next=%2Faccount%2Fsecurity`);

        tick();
        await present(STRICT);
        tick();
        // The cookie is re-issued AFTER the code, with a newer `iat` than the
        // challenge.
        await reissue();
        tick();

        expect(await verdicts(STRICT)).toEqual({ user: 'ok', tenant: 'ok' });
        expect(await verdicts(OPEN)).toEqual({ user: 'ok', tenant: 'ok' });
    });

    it('two owing farms: one code releases one farm, and the person only after both', async () => {
        await join(OTHER);
        await requireCode(OTHER);
        await enrol(OTHER);
        await signIn();
        expect([...((await claims()).mfaPendingTenantIds as string[])].sort()).toEqual([STRICT, OTHER].sort());

        tick();
        await present(STRICT);
        tick();
        await reissue();
        expect(await verdicts(STRICT)).toEqual({ user: 'MFA_REQUIRED', tenant: 'ok' });
        expect((await verdicts(OTHER)).tenant).toBe('MFA_REQUIRED');

        tick();
        await present(OTHER);
        tick();
        await reissue();
        expect(await verdicts(OTHER)).toEqual({ user: 'ok', tenant: 'ok' });
    });

    it('two sessions: a code presented in one does not release the other', async () => {
        await signIn();
        const first = jar.get(sessionCookieName())!;
        tick();
        await present(STRICT);
        tick();

        await signIn(); // a second browser
        expect(await verdicts(STRICT)).toEqual({ user: 'MFA_REQUIRED', tenant: 'MFA_REQUIRED' });

        jar.set(sessionCookieName(), first); // control: the first stays released
        expect(await verdicts(STRICT)).toEqual({ user: 'ok', tenant: 'ok' });
    });

    it('a policy switched on mid-session is asked for on the next request', async () => {
        await prisma.tenantSecuritySettings.update({ where: { tenantId: STRICT }, data: { mfaPolicy: 'DISABLED' } });
        await signIn();
        expect(await verdicts(STRICT)).toEqual({ user: 'ok', tenant: 'ok' }); // control

        await prisma.tenantSecuritySettings.update({ where: { tenantId: STRICT }, data: { mfaPolicy: 'REQUIRED' } });
        tick();
        expect(await verdicts(STRICT)).toEqual({ user: 'MFA_REQUIRED', tenant: 'MFA_REQUIRED' });
    });

    it('a failed read keeps what was owed — it does not release the farm', async () => {
        await signIn();
        const spy = jest.spyOn(prisma.tenantSecuritySettings, 'findMany').mockRejectedValue(new Error('db down'));
        try {
            tick();
            await reissue();
            expect(spy).toHaveBeenCalled();
            // The cookie keeps its list, and both resolvers keep holding.
            expect((await claims()).mfaPendingTenantIds).toEqual([STRICT]);
            expect(await verdicts(STRICT)).toEqual({ user: 'MFA_REQUIRED', tenant: 'MFA_REQUIRED' });
        } finally {
            spy.mockRestore();
        }
    });

    it('a farm past the 50-membership cap is asked for, and its own code page is where the person goes', async () => {
        await prisma.tenantSecuritySettings.update({ where: { tenantId: STRICT }, data: { mfaPolicy: 'DISABLED' } });
        const filler = Array.from({ length: 49 }, (_, i) => `${TAG}-f${String(i).padStart(2, '0')}`);
        for (const id of filler) await join(id);
        const far = `${TAG}-zfar`;
        await join(far); // the 52nd membership: past the claim's cap
        await requireCode(far);
        try {
            await signIn();
            const c = await claims();
            expect(c.membershipsTruncated).toBe(true);
            expect((c.memberships as Array<{ tenantId: string }>).some((m) => m.tenantId === far)).toBe(false);
            expect(c).toMatchObject({ mfaPending: true, mfaPendingTenantIds: [far] });

            expect(await verdicts(far)).toEqual({ user: 'MFA_REQUIRED', tenant: 'MFA_REQUIRED' });
            const held = await edge('/account/security');
            expect(new URL(held.headers.get('location')!).pathname).toBe(`/t/${far}/auth/mfa`);
            // A farm that owes nothing is not held because ANOTHER farm owes.
            expect(await verdicts(OPEN)).toMatchObject({ tenant: 'ok' });
        } finally {
            await prisma.tenantMembership.deleteMany({ where: { userId } });
            await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: far } });
            await prisma.tenant.deleteMany({ where: { id: { in: [...filler, far] } } });
        }
    });

    it.each([
        ['renamed', async () => {
            await prisma.tenant.update({ where: { id: STRICT }, data: { slug: `${STRICT}-renamed` } });
        }],
        ['left', async () => {
            await prisma.tenantMembership.deleteMany({ where: { userId, tenantId: STRICT } });
        }],
    ])('a farm %s after the cookie was written: following the redirects never loops', async (_l, change) => {
        await signIn();
        await change();
        try {
            // Follow the Edge's redirects from a person page, as a browser would.
            const seen: string[] = [];
            let path = '/account/security';
            for (let hop = 0; hop < 6; hop++) {
                expect(seen).not.toContain(path); // a loop is a path seen twice
                seen.push(path);
                const res = await edge(path);
                const to = res.headers.get('location');
                if (!to) break;
                const u = new URL(to);
                path = `${u.pathname}${u.search}`;
            }
            // One hop, to the stale farm's code page, which the Edge lets
            // through; nothing sends the person on from there.
            expect(seen.length).toBeLessThanOrEqual(2);
            expect((await edge(seen[seen.length - 1])).headers.get('location')).toBeNull();

            // Once the cookie is re-minted it names the farm as it is now.
            tick();
            await reissue();
            const after = (await edge('/account/security')).headers.get('location');
            if (_l === 'renamed') expect(new URL(after!).pathname).toBe(`/t/${STRICT}-renamed/auth/mfa`);
            else expect(after).toBeNull();
        } finally {
            await prisma.tenant.update({ where: { id: STRICT }, data: { slug: STRICT } }).catch(() => undefined);
        }
    });

    it('removed from the only owing farm: the flag clears with the list', async () => {
        await signIn();
        expect(await verdicts(OPEN)).toEqual({ user: 'MFA_REQUIRED', tenant: 'ok' });
        await prisma.tenantMembership.deleteMany({ where: { userId, tenantId: STRICT } });
        tick();
        expect(await verdicts(OPEN)).toEqual({ user: 'ok', tenant: 'ok' });
    });

    it('a server-rendered farm page asks for the code itself, whatever the cookie claims', async () => {
        await signIn();
        // A cookie that says nothing is owed — stale, or written by hand.
        const c = await claims();
        const { iat: _i, exp: _e, jti: _j, ...rest } = c;
        jar.set(sessionCookieName(), await encode({
            token: { ...rest, mfaPending: false, mfaPendingTenantIds: [] },
            secret: SECRET,
        }));
        // The Edge goes by the cookie and lets the page through …
        expect((await edge(`/t/${STRICT}/dashboard`)).headers.get('location')).toBeNull();

        /** What the farm layout's context call does for `path`: 'ok', or where it redirects. */
        const render = async (slug: string, path: string) => {
            reqHeaders.set(REQUEST_PATHNAME_HEADER, path);
            try {
                await getTenantServerContext({ tenantSlug: slug, userId });
                return 'ok';
            } catch (err) {
                const digest = String((err as { digest?: string }).digest ?? '');
                if (!digest.startsWith('NEXT_REDIRECT')) throw err;
                return digest.split(';')[2];
            } finally {
                reqHeaders.delete(REQUEST_PATHNAME_HEADER);
            }
        };

        // … but the page does not render the farm: it sends the person to the code.
        expect(await render(STRICT, `/t/${STRICT}/dashboard`)).toBe(
            `/t/${STRICT}/auth/mfa?next=${encodeURIComponent(`/t/${STRICT}/dashboard`)}`,
        );
        // Controls: the farm that asks for nothing, and the code page itself.
        expect(await render(OPEN, `/t/${OPEN}/dashboard`)).toBe('ok');
        expect(await render(STRICT, `/t/${STRICT}/auth/mfa`)).toBe('ok');

        tick();
        await present(STRICT);
        tick();
        expect(await render(STRICT, `/t/${STRICT}/dashboard`)).toBe('ok');
    });

    it('a native credential is refused while owed, whatever the cookie claims', async () => {
        await signIn();
        // Claims that say nothing is owed: the route must not take their word.
        const c = await claims();
        const { iat: _i, exp: _e, jti: _j, ...rest } = c;
        jar.set(sessionCookieName(), await encode({
            token: { ...rest, mfaPending: false, mfaPendingTenantIds: [] },
            secret: SECRET,
        }));
        const asked = () => issueNativeToken(new NextRequest('http://localhost:3000/api/auth/token', {
            method: 'POST',
            headers: { cookie: `${sessionCookieName()}=${jar.get(sessionCookieName())}` },
        }), ROUTE_CTX);

        const refused = await asked();
        expect(refused.status).toBe(403);
        expect((await refused.json()).error).toBe('mfa_required');

        tick();
        await present(STRICT);
        expect((await asked()).status).toBe(200); // control
    });

    it('a passkey cannot be registered with a bearer while a farm is owed — at either step', async () => {
        await signIn();
        const c = await claims();
        // A bearer as `/api/auth/token` would mint it, claiming nothing owed.
        const access = await encode({
            token: { sub: userId, userId, userSessionId: c.userSessionId, mfaPending: false, memberships: c.memberships },
            secret: SECRET,
        });
        jar.clear();
        reqHeaders.set('authorization', `Bearer ${access}`);
        const register = () => registerPasskey(new NextRequest('http://localhost:3000/api/account/passkeys', {
            method: 'POST',
            headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
            body: JSON.stringify({ unreadable: true }),
        }), ROUTE_CTX);

        const options = () => passkeyOptions(new NextRequest('http://localhost:3000/api/account/passkeys/options', {
            method: 'POST',
            headers: { authorization: `Bearer ${access}` },
        }), ROUTE_CTX);

        // Neither the challenge nor the finish is offered while a farm is owed.
        const noChallenge = await options();
        expect(noChallenge.status).toBe(403);
        expect((await noChallenge.json()).error.code).toBe('MFA_REQUIRED');
        const refused = await register();
        expect(refused.status).toBe(403);
        expect((await refused.json()).error.code).toBe('MFA_REQUIRED');

        // Control: once THIS session presents, the route goes on to read the
        // (deliberately unreadable) passkey response.
        expect(await recordSecondFactorPresented({ userSessionId: c.userSessionId as string, userId, tenantId: STRICT })).toBe(true);
        const challenge = await options();
        expect(challenge.status).toBe(200);
        expect(typeof (await challenge.json()).options.challenge).toBe('string');
        const read = await register();
        expect(read.status).toBe(400);
        expect((await read.json()).error.code).toBe('PASSKEY_RESPONSE_INVALID');
    });

    it('an OPERATOR reaches exactly the code steps of their farm, and nothing else', async () => {
        await prisma.tenantMembership.updateMany({ where: { userId, tenantId: STRICT }, data: { role: 'MECHANISATOR' } });
        await signIn();

        const lockedTo = (res: Response) => new URL(res.headers.get('location') ?? 'http://x/').pathname;
        expect((await claims()).memberships).toEqual(
            expect.arrayContaining([expect.objectContaining({ tenantId: STRICT, role: 'MECHANISATOR' })]),
        );
        // The code page and the enrolment page are let through (and the code
        // page is where an owed farm sends them) …
        for (const page of [`/t/${STRICT}/auth/mfa`, `/t/${STRICT}/security/mfa`]) {
            const res = await edge(page);
            expect([page, res.status, res.headers.get('location')]).toEqual([page, 200, null]);
        }
        // … and the APIs that present or set up a code are not refused by the lockdown.
        for (const [path, method] of [
            [`/api/t/${STRICT}/security/mfa/challenge/verify`, 'POST'],
            [`/api/t/${STRICT}/security/mfa/enroll/start`, 'POST'],
            [`/api/t/${STRICT}/security/mfa/enroll/verify`, 'POST'],
            [`/api/t/${STRICT}/security/mfa/enroll`, 'GET'],
        ] as const) {
            const res = await edge(path, method);
            // Passed on to the route: the Edge answered nothing of its own.
            expect([path, method, res.status, res.headers.get('location')]).toEqual([path, method, 200, null]);
        }
        // Not the farm's policy, and not removing an enrolment.
        for (const [path, method] of [
            [`/api/t/${STRICT}/security/mfa/policy`, 'PUT'],
            [`/api/t/${STRICT}/security/mfa/enroll`, 'DELETE'],
        ] as const) {
            const res = await edge(path, method);
            expect(res.status).toBe(403);
            expect(await res.json()).toEqual({ error: 'operator_scope' });
        }
        // Any other page of the farm: to the code first, while it is owed …
        expect(lockedTo(await edge(`/t/${STRICT}/dashboard`))).toBe(`/t/${STRICT}/auth/mfa`);
        // … and, once presented, to /my-work — the lockdown itself is intact,
        // and the code page no longer bounces an operator there.
        tick();
        await present(STRICT);
        tick();
        await reissue();
        expect(lockedTo(await edge(`/t/${STRICT}/dashboard`))).toBe(`/t/${STRICT}/my-work`);
    });
});
