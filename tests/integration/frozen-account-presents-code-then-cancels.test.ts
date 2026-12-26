/**
 * A person waiting for deletion, in a farm that REQUIRES a second factor, can
 * present the code and then cancel. End to end against the database: the real
 * deletion freeze, the real challenge route with a real code, the real re-mint
 * through the `jwt` callback, and the real cancel.
 *
 * Cancelling refuses `MFA_REQUIRED` while the farm's code is owed, and
 * presenting it is a farm-path POST. If the freeze refused that POST, nobody in
 * this state could ever cancel.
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
import { DELETE as REMOVE_ENROLMENT } from '@/app/api/t/[tenantSlug]/security/mfa/enroll/route';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const jwtCallback = authOptions.callbacks!.jwt as unknown as (a: unknown) => Promise<Record<string, unknown>>;

const TAG = `frz-${randomUUID().slice(0, 8)}`;
const FARM = `${TAG}-strict`;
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

describeFn('frozen, in a farm that requires a code: present it, then cancel', () => {
    beforeAll(async () => {
        await prisma.tenant.create({ data: { id: FARM, name: FARM, slug: FARM } });
        userId = (await prisma.user.create({
            data: { email: `${TAG}@example.test`, name: 'Leaving', deletionRequestedAt: new Date() },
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
        await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: FARM } });
    });

    it('cancel is refused for the code, the freeze lets the code through, and then cancel works', async () => {
        token = await jwtCallback({
            token: {
                sub: userId, userId, email: `${TAG}@example.test`,
                tenantId: FARM, tenantSlug: FARM, role: 'EDITOR',
                memberships: [{ tenantId: FARM, slug: FARM, role: 'EDITOR' }],
                iat: Math.floor(Date.now() / 1000) - 5,
                userSessionId: SESSION_ID,
            },
            trigger: undefined,
        });
        expect(token.mfaPendingTenantIds).toEqual([FARM]);

        // Owing the farm's code, the cancel is refused for that reason.
        const first = await cancel();
        expect(first.status).toBe(403);
        expect(await codeOf(first)).toBe('MFA_REQUIRED');

        // Control: the freeze is live here. Removing the enrolment is a farm
        // write but not a step towards presenting a code, so it stays frozen.
        const removal = await REMOVE_ENROLMENT(
            new NextRequest(`https://app.agrent.bg/api/t/${FARM}/security/mfa/enroll`, { method: 'DELETE', headers }),
            { params: Promise.resolve({ tenantSlug: FARM }) },
        );
        expect(await codeOf(removal)).toBe('ACCOUNT_DELETION_PENDING');

        // The code goes through the freeze and is recorded on this session.
        const presented = await verify(totpNow(secret));
        expect(presented.status).toBe(200);
        expect(((await presented.json()) as { success?: boolean }).success).toBe(true);

        // The re-mint the code page performs, then the cancel.
        token = await jwtCallback({ token, trigger: undefined });
        expect(token.mfaPendingTenantIds).toEqual([]);
        const second = await cancel();
        expect(second.status).toBe(200);
        expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).deletionRequestedAt).toBeNull();
    }, 60_000);
});
