/**
 * The phone's half of #3792: a SUSPENDED person on a native BEARER, owing a
 * farm's second factor, while their own erasure is pending.
 *
 * A person route's `MFA_REQUIRED` carries no farm in its path, and a suspended
 * person cannot read `/me` to find one, so the refusal itself names the farm
 * (`params.tenantSlug`). The challenge route must then accept the code from
 * that suspended bearer, or the phone has nowhere to send it.
 *
 * The bearer goes through the real `auth()` fallback (`resolveBearerSession`)
 * and the real session shaper; only the request headers are doubles.
 */
import crypto, { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';

import { DB_AVAILABLE } from './db-helper';

beforeAll(() => {
    process.env.RATE_LIMIT_ENABLED = '0';
});

const reqHeaders = new Map<string, string>();
jest.mock('next/headers', () => ({
    cookies: async () => ({
        getAll: () => [],
        get: () => undefined,
        has: () => false,
        set: () => undefined,
        delete: () => undefined,
    }),
    headers: async () => new Headers([...reqHeaders.entries()]),
}));

jest.mock('@/lib/security/rate-limit-middleware', () => ({
    ...jest.requireActual('@/lib/security/rate-limit-middleware'),
    checkRateLimitDistributed: jest.fn(async () => ({ allowed: true, remaining: 4, retryAfterMs: 0 })),
    resetRateLimitDistributed: jest.fn(async () => undefined),
}));

import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { encryptTotpSecret, generateTotpSecret } from '@/lib/security/totp-crypto';
import { DELETE as CANCEL } from '@/app/api/account/deletion/route';
import { POST as VERIFY } from '@/app/api/t/[tenantSlug]/security/mfa/challenge/verify/route';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `sbr-${randomUUID().slice(0, 8)}`;
const FARM = `${TAG}-strict`;
const SESSION_ID = `${TAG}-session`;
let userId = '';
let secret = '';
let bearer = '';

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

const headers = () => ({ authorization: `Bearer ${bearer}`, 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/json' });

describeFn('a suspended bearer owing a farm\u2019s code: the refusal names the farm, and the code is accepted', () => {
    beforeAll(async () => {
        await prisma.tenant.create({ data: { id: FARM, name: FARM, slug: FARM } });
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
        // As the phone holds it after a password sign-in into a farm that
        // requires a code: pending, and nothing presented yet.
        bearer = await encode({
            token: {
                sub: userId, userId, userSessionId: SESSION_ID, mfaPending: true,
                memberships: [{ tenantId: FARM, slug: FARM, role: 'EDITOR' }],
            },
            secret: env.AUTH_SECRET!,
        });
        reqHeaders.set('authorization', `Bearer ${bearer}`);
    }, 60_000);

    afterAll(async () => {
        await prisma.userMfaEnrollment.deleteMany({ where: { userId } });
        await prisma.userSession.deleteMany({ where: { userId } });
        await prisma.tenantMembership.deleteMany({ where: { userId } });
        await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: FARM } });
    });

    it('cancel names the farm; that farm\u2019s challenge accepts the suspended bearer', async () => {
        const refused = await CANCEL(
            new NextRequest('https://app.agrent.bg/api/account/deletion', { method: 'DELETE', headers: headers() }),
            { params: Promise.resolve({}) },
        );
        expect(refused.status).toBe(403);
        const error = ((await refused.json()) as { error?: { code?: string; params?: unknown } }).error;
        expect(error?.code).toBe('MFA_REQUIRED');
        // Derived from the per-request list, not minted into the token: the
        // token carries no `mfaOwingSlug` at all.
        expect(error?.params).toEqual({ tenantSlug: FARM });

        const presented = await VERIFY(
            new NextRequest(`https://app.agrent.bg/api/t/${FARM}/security/mfa/challenge/verify`, {
                method: 'POST',
                headers: headers(),
                body: JSON.stringify({ code: totpNow(secret) }),
            }),
            { params: Promise.resolve({ tenantSlug: FARM }) },
        );
        expect(presented.status).toBe(200);
        expect(((await presented.json()) as { success?: boolean }).success).toBe(true);
        // Recorded on THIS session's row, which is what the next refresh reads.
        const row = await prisma.userSession.findUniqueOrThrow({ where: { sessionId: SESSION_ID } });
        expect(row.mfaEnrollmentIds.length).toBe(1);
        // Control: the suspension is real and still in force.
        expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).suspendedAt).not.toBeNull();
    }, 60_000);
});
