/**
 * A SUSPENDED person waiting for their own deletion, in a farm that requires
 * a second factor, can present the code from `/suspended` and then cancel.
 * End to end against the database, with the suspension REAL (`suspendedAt`
 * set, `isAccountSuspended` not mocked): the real challenge route with a real
 * code, the real re-mint through the `jwt` callback, and the real cancel.
 *
 * The farm's code page is out of reach for this person (the tenant layout
 * sends a suspended account to `/suspended`), so the page asks for the code
 * through the same challenge route. A farm whose code was never set up cannot
 * be answered that way, and the page's list says so.
 */
import crypto, { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';

import { DB_AVAILABLE } from './db-helper';

beforeAll(() => {
    process.env.RATE_LIMIT_ENABLED = '0';
});

let token: Record<string, unknown> = {};
const getToken = jest.fn(async () => token);
jest.mock('next-auth/jwt', () => ({ getToken: () => getToken() }));

// `auth()` resolves the cookie this test holds, through the real session
// callback, so the routes see exactly the claims a browser would carry.
jest.mock('@/auth', () => {
    const actual = jest.requireActual<typeof import('@/auth')>('@/auth');
    return {
        ...actual,
        auth: async () =>
            actual.authOptions.callbacks!.session!({ session: { user: {}, expires: '' }, token } as never),
    };
});

jest.mock('@/lib/security/rate-limit-middleware', () => ({
    ...jest.requireActual('@/lib/security/rate-limit-middleware'),
    checkRateLimitDistributed: jest.fn(async () => ({ allowed: true, remaining: 4, retryAfterMs: 0 })),
    resetRateLimitDistributed: jest.fn(async () => undefined),
}));

import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { authOptions } from '@/auth';
import { encryptTotpSecret, generateTotpSecret } from '@/lib/security/totp-crypto';
import { DELETE as CANCEL } from '@/app/api/account/deletion/route';
import { POST as VERIFY } from '@/app/api/t/[tenantSlug]/security/mfa/challenge/verify/route';
import { listFarmsOwingCodeToCancel } from '@/app-layer/usecases/erasure-cancel-codes';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const jwtCallback = authOptions.callbacks!.jwt as unknown as (a: unknown) => Promise<Record<string, unknown>>;

const TAG = `sus-${randomUUID().slice(0, 8)}`;
const FARM = `${TAG}-strict`;
const UNSET = `${TAG}-unset`;
const SESSION_ID = `${TAG}-session`;
const headers = { 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/json' };
let userId = '';
let secret = '';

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

const cancel = () =>
    CANCEL(new NextRequest('https://app.agrent.bg/api/account/deletion', { method: 'DELETE', headers }), {
        params: Promise.resolve({}),
    });
const verify = (code: string) =>
    VERIFY(
        new NextRequest(`https://app.agrent.bg/api/t/${FARM}/security/mfa/challenge/verify`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ code }),
        }),
        { params: Promise.resolve({ tenantSlug: FARM }) },
    );
const codeOf = async (res: Response) => ((await res.json()) as { error?: { code?: string } }).error?.code;

describeFn('suspended, in a farm that requires a code: present it from /suspended, then cancel', () => {
    beforeAll(async () => {
        await prisma.tenant.create({ data: { id: FARM, name: FARM, slug: FARM } });
        await prisma.tenant.create({ data: { id: UNSET, name: UNSET, slug: UNSET } });
        userId = (await prisma.user.create({
            data: {
                email: `${TAG}@example.test`, name: 'Suspended', suspendedAt: new Date(),
                deletionRequestedAt: new Date(), deletionRequestedBy: 'SELF',
            },
            select: { id: true },
        })).id;
        await prisma.tenantMembership.create({ data: { tenantId: FARM, userId, role: 'EDITOR', status: 'ACTIVE' } });
        await prisma.tenantSecuritySettings.create({ data: { tenantId: FARM, mfaPolicy: 'REQUIRED' } });
        secret = generateTotpSecret();
        await prisma.userMfaEnrollment.create({
            data: {
                userId, tenantId: FARM, type: 'TOTP', isVerified: true, verifiedAt: new Date(),
                secretEncrypted: encryptTotpSecret(secret, env.AUTH_SECRET!),
            },
        });
        await prisma.userSession.create({
            data: { sessionId: SESSION_ID, userId, tenantId: FARM, expiresAt: new Date(Date.now() + 86_400_000) },
        });
    }, 60_000);

    afterAll(async () => {
        await prisma.userMfaEnrollment.deleteMany({ where: { userId } });
        await prisma.userSession.deleteMany({ where: { userId } });
        await prisma.tenantMembership.deleteMany({ where: { userId } });
        await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: { in: [FARM, UNSET] } } });
    });

    const mint = () => jwtCallback({
        token: {
            sub: userId, userId, email: `${TAG}@example.test`,
            tenantId: FARM, tenantSlug: FARM, role: 'EDITOR',
            memberships: [{ tenantId: FARM, slug: FARM, role: 'EDITOR' }],
            iat: Math.floor(Date.now() / 1000) - 5,
            userSessionId: SESSION_ID,
        },
        trigger: undefined,
    });

    it('the page lists the farm, the cancel is refused for the code, the code clears it, and the cancel works', async () => {
        token = await mint();
        expect(token.mfaPendingTenantIds).toEqual([FARM]);

        const listed = await listFarmsOwingCodeToCancel({ userId, userSessionId: SESSION_ID });
        expect(listed).toEqual([{ tenantId: FARM, slug: FARM, name: FARM, canPresent: true }]);

        // Suspended AND owing: refused for the code, not for the suspension,
        // and the refusal names the farm to send it to (#3792).
        const first = await cancel();
        expect(first.status).toBe(403);
        const refusal = ((await first.json()) as { error?: { code?: string; params?: unknown } }).error;
        expect(refusal?.code).toBe('MFA_REQUIRED');
        expect(refusal?.params).toEqual({ tenantSlug: FARM });

        // The challenge route admits a suspended person.
        const presented = await verify(totpNow(secret));
        expect(presented.status).toBe(200);
        expect(((await presented.json()) as { success?: boolean }).success).toBe(true);

        token = await jwtCallback({ token, trigger: undefined });
        expect(token.mfaPendingTenantIds).toEqual([]);
        expect(await listFarmsOwingCodeToCancel({ userId, userSessionId: SESSION_ID })).toEqual([]);

        const second = await cancel();
        expect(second.status).toBe(200);
        const after = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
        expect(after.deletionRequestedAt).toBeNull();
        // Cancelling lifts nothing else.
        expect(after.suspendedAt).not.toBeNull();
    }, 60_000);

    it('a farm that requires a code never set up is listed as one the page cannot answer', async () => {
        await prisma.user.update({ where: { id: userId }, data: { deletionRequestedAt: new Date(), deletionRequestedBy: 'SELF' } });
        await prisma.tenantMembership.create({ data: { tenantId: UNSET, userId, role: 'EDITOR', status: 'ACTIVE' } });
        await prisma.tenantSecuritySettings.create({ data: { tenantId: UNSET, mfaPolicy: 'REQUIRED' } });

        const listed = await listFarmsOwingCodeToCancel({ userId, userSessionId: SESSION_ID });
        expect(listed).toContainEqual({ tenantId: UNSET, slug: UNSET, name: UNSET, canPresent: false });
        // Control: the farm already answered this session is not asked again.
        expect(listed.map((f) => f.tenantId)).not.toContain(FARM);
    }, 60_000);
});
