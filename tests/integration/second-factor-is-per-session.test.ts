/**
 * A farm's second factor is presented by a SESSION, not by a person.
 *
 * Runs the real `jwt` callback, challenge route, token route and passkey
 * routes against real rows for a member of two farms: the primary one asks for
 * nothing, the second one REQUIRES a factor. Every refusal has the same call
 * succeeding for a session that did present it.
 */
import { createHmac, randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';
import type { JWT } from 'next-auth/jwt';

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({
    ...jest.requireActual<Record<string, unknown>>('next-auth/jwt'),
    getToken: (...a: unknown[]) => getToken(...a),
}));
jest.mock('next/headers', () => ({
    headers: async () => new Map([['authorization', 'Bearer synthetic']]),
    cookies: async () => ({ get: () => undefined }),
}));
// No cookie session: every call below arrives as a bearer.
jest.mock('next-auth', () => ({
    ...jest.requireActual<Record<string, unknown>>('next-auth'),
    getServerSession: async () => null,
}));

import { DB_AVAILABLE } from './db-helper';
import { authOptions } from '@/auth';
import { POST as passkeyOptions } from '@/app/api/account/passkeys/options/route';
import { POST as passkeyFinish } from '@/app/api/account/passkeys/route';
import { POST as issueTokens } from '@/app/api/auth/token/route';
import { POST as challenge } from '@/app/api/t/[tenantSlug]/security/mfa/challenge/verify/route';
import { env } from '@/env';
import { prisma } from '@/lib/prisma';
import { encryptTotpSecret, generateTotpSecret } from '@/lib/security/totp-crypto';
import { TERMS_VERSION } from '@/lib/legal/terms';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `sfps-${randomUUID().slice(0, 8)}`;
const OPEN = `${TAG}-a`;
const STRICT = `${TAG}-b`;
const email = `${TAG}@example.test`;
const secret = generateTotpSecret();
let userId = '';

const jwt = (args: Record<string, unknown>) => authOptions.callbacks!.jwt!(args as never) as Promise<JWT>;
/** What NextAuth does on every session read; the cookie is stamped anew. */
const reread = (token: JWT) => jwt({ token: { ...token, iat: Math.floor(Date.now() / 1000) + 120 } });
const signIn = (provider = 'credentials') =>
    jwt({ token: { email }, user: { id: userId, email }, account: { provider } });

/** The current code for a base32 secret (RFC 6238), as an authenticator shows it. */
function generateTotpCode(base32: string): string {
    const bits = [...base32].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
    const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((b) => parseInt(b, 2)));
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
    const mac = createHmac('sha1', key).update(counter).digest();
    const at = mac[mac.length - 1]! & 0x0f;
    return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

function post(path: string, body: unknown = {}) {
    return new NextRequest(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.41' },
        body: JSON.stringify(body),
    });
}
const NO_PARAMS = { params: Promise.resolve({}) };

async function presentStrictFactor(token: JWT) {
    getToken.mockResolvedValue({ ...token });
    return challenge(post(`/api/t/${STRICT}/security/mfa/challenge/verify`, { code: generateTotpCode(secret) }), {
        params: Promise.resolve({ tenantSlug: STRICT }),
    });
}

describeFn('a second factor belongs to the session that presented it', () => {
    const rateMode = process.env.RATE_LIMIT_MODE;
    beforeAll(async () => {
        process.env.RATE_LIMIT_MODE = 'memory';
        userId = (await prisma.user.create({
            data: { email, emailVerified: new Date(), acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION, accessGrantedAt: new Date(), ageConfirmedAt: new Date() },
            select: { id: true },
        })).id;
        for (const [id, createdAt] of [[OPEN, '2026-01-01'], [STRICT, '2026-02-01']] as const) {
            await prisma.tenant.create({ data: { id, name: id, slug: id } });
            await prisma.tenantMembership.create({
                data: { tenantId: id, userId, role: 'EDITOR', status: 'ACTIVE', createdAt: new Date(createdAt) },
            });
        }
        await prisma.tenantSecuritySettings.create({ data: { tenantId: STRICT, mfaPolicy: 'REQUIRED' } });
        await prisma.userMfaEnrollment.create({
            data: {
                userId, tenantId: STRICT, type: 'TOTP', isVerified: true, verifiedAt: new Date(),
                secretEncrypted: encryptTotpSecret(secret, env.AUTH_SECRET!),
            },
        });
    }, 60_000);
    afterAll(async () => {
        if (rateMode === undefined) delete process.env.RATE_LIMIT_MODE;
        else process.env.RATE_LIMIT_MODE = rateMode;
        await prisma.userSession.deleteMany({ where: { userId } });
        await prisma.tenantMembership.deleteMany({ where: { userId } });
    });

    it('one session answering does not release another, and stays released itself', async () => {
        const waiting = await reread(await signIn());
        const mine = await reread(await signIn());
        expect(waiting.mfaPendingTenantIds).toEqual([STRICT]);
        expect(mine.mfaPending).toBe(true);

        expect((await presentStrictFactor(mine)).status).toBe(200);

        // Released, session-wide flag included, and still released after the
        // cookie has been re-encoded twice.
        const once = await reread(mine);
        const twice = await reread(once);
        expect(twice).toMatchObject({ mfaPending: false, mfaPendingTenantIds: [] });
        expect(await reread(waiting)).toMatchObject({ mfaPending: true, mfaPendingTenantIds: [STRICT] });
    });

    it('a cookie fresh from sign-in cannot be exchanged while another farm is owed', async () => {
        // Since #3798 the sign-in pass lists every farm that asks for a
        // code, so the fresh cookie already says so. The route still asks
        // for itself rather than trust the cookie.
        const fresh = await signIn();
        expect(fresh).toMatchObject({ mfaPending: true, mfaPendingTenantIds: [STRICT] });
        getToken.mockResolvedValue({ ...fresh, mfaPending: false, mfaPendingTenantIds: [] });
        expect((await issueTokens(post('/api/auth/token'), NO_PARAMS)).status).toBe(403);
        getToken.mockResolvedValue({ ...fresh });
        const refused = await issueTokens(post('/api/auth/token'), NO_PARAMS);
        expect(refused.status).toBe(403);
        expect(await refused.json()).toEqual({ error: 'mfa_required' });

        await presentStrictFactor(fresh);
        // The next pass re-mints the cookie, which then says nothing is owed.
        getToken.mockResolvedValue({ ...(await reread(fresh)) });
        expect((await issueTokens(post('/api/auth/token'), NO_PARAMS)).status).toBe(200);
    });

    it('a passkey cannot be added by a session that still owes a farm its factor', async () => {
        const phone = await signIn();
        const begin = async () => {
            getToken.mockResolvedValue({ ...phone, mfaPending: false });
            return passkeyOptions(post('/api/account/passkeys/options'), NO_PARAMS);
        };
        const finish = async () => {
            getToken.mockResolvedValue({ ...phone, mfaPending: false });
            return passkeyFinish(post('/api/account/passkeys', {}), NO_PARAMS);
        };

        for (const res of [await begin(), await finish()]) {
            expect(res.status).toBe(403);
            expect((await res.json()).error.code).toBe('MFA_REQUIRED');
        }

        await presentStrictFactor(phone);
        expect((await begin()).status).toBe(200);
        // Past the gate: refused for its empty body, no longer for the factor.
        expect((await (await finish()).json()).error.code).toBe('PASSKEY_RESPONSE_INVALID');
    });

    it('a passkey sign-in is satisfied for every farm, on the row as well as the cookie', async () => {
        const token = await signIn('passkey');
        expect(await reread(token)).toMatchObject({ mfaPending: false, mfaPendingTenantIds: [] });
        // The phone's tokens are minted from the row and carry no such claim.
        const { mfaByPasskey: _claim, ...fromRow } = token;
        expect(await reread(fromRow as JWT)).toMatchObject({ mfaPending: false, mfaPendingTenantIds: [] });
    });
});
