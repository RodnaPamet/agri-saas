/**
 * #3798 — the whole way through for a web person whose PRIMARY farm asks for
 * no code and has no enrolment, while another farm REQUIRES one.
 *
 * Real pieces: the `jwt` callback (`authOptions.callbacks.jwt`, which
 * recomputes `mfaPendingTenantIds` from the database), the middleware, and
 * `verifyMfaChallenge` with a real TOTP code computed here by RFC 6238.
 *
 *   1. jwt: the session owes STRICT only.
 *   2. middleware: `/account/security` → STRICT's code page, keeping `next`.
 *      It was the PRIMARY's, where there is nothing to enter (no enrolment,
 *      so the page offers to enrol a code the farm never asked for).
 *   3. verify on STRICT, then jwt again: nothing owed, session flag clear.
 *   4. middleware: `/account/security` goes through.
 *
 * A second case shows why the old target looped: a code presented on the
 * PRIMARY (enrolled there for the purpose) leaves STRICT owed, so the person
 * path is held again.
 */
import crypto, { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';

import { DB_AVAILABLE } from './db-helper';

jest.mock('@/lib/rate-limit/authRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/rate-limit/authRateLimit'),
    authRateLimit: () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));
jest.mock('@/lib/rate-limit/apiReadRateLimit', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/rate-limit/apiReadRateLimit'),
    checkApiReadRateLimit: async () => ({ allowed: true, remaining: 10, retryAfterSeconds: 0 }),
}));

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));

import { prisma } from '@/lib/prisma';
import { env } from '@/env';
import { authOptions } from '@/auth';
import middleware from '@/middleware';
import { verifyMfaChallenge } from '@/app-layer/usecases/mfa-challenge';
import { recordSecondFactor } from '@/lib/security/session-tracker';
import { encryptTotpSecret, generateTotpSecret } from '@/lib/security/totp-crypto';
import { assertNoSecondFactorOwed } from '@/app-layer/context';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

type Callbacks = NonNullable<typeof authOptions.callbacks>;
const jwtCallback = authOptions.callbacks!.jwt as NonNullable<Callbacks['jwt']>;
const NO_EVENT = {} as unknown as Parameters<typeof middleware>[1];

const TAG = `mppl-${randomUUID().slice(0, 8)}`;
const OPEN = `${TAG}-open`; // primary; no policy, no enrolment
const STRICT = `${TAG}-strict`; // REQUIRED
const SESSION_ID = `${TAG}-session`;
let userId = '';
let strictSecret = '';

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

function baseToken(): Record<string, unknown> {
    return {
        sub: userId,
        userId,
        email: `${TAG}@example.test`,
        tenantId: OPEN,
        tenantSlug: OPEN,
        role: 'OWNER',
        memberships: [
            { tenantId: OPEN, slug: OPEN, role: 'OWNER' },
            { tenantId: STRICT, slug: STRICT, role: 'EDITOR' },
        ],
        // Issued a little before the code is entered, as a real sign-in is.
        iat: Math.floor(Date.now() / 1000) - 5,
        mfaPending: true,
        // The session row the second factor is recorded on.
        userSessionId: SESSION_ID,
    };
}

/** A correct code for `tenantId`, recorded on this session as the challenge route records it. */
async function present(tenantId: string, secret: string): Promise<void> {
    const result = await verifyMfaChallenge(userId, tenantId, totpNow(secret), 4);
    expect(result).toMatchObject({ success: true });
    expect(await recordSecondFactor({ sessionId: SESSION_ID, userId, enrollmentId: result.enrollmentId! })).toBe(true);
}

async function refresh(token: Record<string, unknown>) {
    return (await jwtCallback({ token, trigger: undefined } as never)) as Record<string, unknown>;
}

async function personPage(token: Record<string, unknown>) {
    getToken.mockResolvedValue(token);
    return middleware(new NextRequest('http://localhost:3000/account/security'), NO_EVENT);
}

describeFn('a person page reaches the farm that owes the code (#3798)', () => {
    beforeAll(async () => {
        for (const id of [OPEN, STRICT]) {
            await prisma.tenant.upsert({ where: { id }, update: {}, create: { id, name: id, slug: id } });
        }
        userId = (await prisma.user.create({ data: { email: `${TAG}@example.test`, name: 'Two farms' }, select: { id: true } })).id;
        // Real memberships, oldest first, so OPEN is the primary: which farms
        // owe is read from these, not from the token's claim. EDITOR, so the
        // last-OWNER trigger does not refuse the cleanup.
        await prisma.tenantMembership.createMany({
            data: [
                { tenantId: OPEN, userId, role: 'EDITOR', status: 'ACTIVE', createdAt: new Date(Date.now() - 60_000) },
                { tenantId: STRICT, userId, role: 'EDITOR', status: 'ACTIVE' },
            ],
        });
        await prisma.userSession.create({
            data: { sessionId: SESSION_ID, userId, tenantId: OPEN, expiresAt: new Date(Date.now() + 86_400_000) },
        });
        await prisma.tenantSecuritySettings.create({ data: { tenantId: STRICT, mfaPolicy: 'REQUIRED' } });
        strictSecret = generateTotpSecret();
        await prisma.userMfaEnrollment.create({
            data: {
                userId,
                tenantId: STRICT,
                type: 'TOTP',
                secretEncrypted: encryptTotpSecret(strictSecret, env.AUTH_SECRET!),
                isVerified: true,
                verifiedAt: new Date(),
            },
        });
    }, 60_000);

    afterAll(async () => {
        await prisma.userMfaEnrollment.deleteMany({ where: { userId } });
        await prisma.userSession.deleteMany({ where: { userId } });
        await prisma.tenantMembership.deleteMany({ where: { userId } });
        await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: { in: [OPEN, STRICT] } } });
    });

    beforeEach(async () => {
        await prisma.userMfaEnrollment.updateMany({ where: { userId }, data: { lastChallengeAt: null } });
        await prisma.userMfaEnrollment.deleteMany({ where: { userId, tenantId: OPEN } });
        await prisma.userSession.updateMany({ where: { sessionId: SESSION_ID }, data: { mfaEnrollmentIds: [] } });
    });

    it('sends the person to STRICT, and its code releases the person page', async () => {
        const owing = await refresh(baseToken());
        expect(owing.mfaPendingTenantIds).toEqual([STRICT]);
        expect(owing.mfaPending).toBe(true);

        const held = await personPage(owing);
        expect(held.status).toBe(307);
        const to = new URL(held.headers.get('location')!);
        expect(`${to.pathname}${to.search}`).toBe(`/t/${STRICT}/auth/mfa?next=%2Faccount%2Fsecurity`);

        await present(STRICT, strictSecret);

        const cleared = await refresh(owing);
        expect(cleared.mfaPendingTenantIds).toEqual([]);
        expect(cleared.mfaPending).toBe(false);

        const through = await personPage(cleared);
        // Not held: no redirect to any code page.
        expect(through.headers.get('location') ?? '').not.toContain('/auth/mfa');
    });

    it('the FIRST cookie already names a non-primary farm that owes a code', async () => {
        try {
            const email = `${TAG}@example.test`;
            const first = (await jwtCallback({
                token: { sub: userId, email },
                user: { id: userId, email },
                account: { provider: 'credentials', type: 'credentials', providerAccountId: userId },
                trigger: 'signIn',
            } as never)) as Record<string, unknown>;

            expect(first.tenantSlug).toBe(OPEN); // the primary asks for no code
            expect(first.mfaPendingTenantIds).toEqual([STRICT]);
            expect(first.mfaPending).toBe(true);

            // The Edge holds both a person page and the owing farm's pages
            // with that first cookie, before any later pass re-mints it.
            const person = await personPage(first);
            expect(new URL(person.headers.get('location')!).pathname).toBe(`/t/${STRICT}/auth/mfa`);
            getToken.mockResolvedValue(first);
            const farmPage = await middleware(new NextRequest(`http://localhost:3000/t/${STRICT}/dashboard`), NO_EVENT);
            expect(new URL(farmPage.headers.get('location')!).pathname).toBe(`/t/${STRICT}/auth/mfa`);
            // Control: the farm that asks for nothing is not held.
            const openPage = await middleware(new NextRequest(`http://localhost:3000/t/${OPEN}/dashboard`), NO_EVENT);
            expect(openPage.headers.get('location') ?? '').not.toContain('/auth/mfa');
        } finally {
            await prisma.userSession.deleteMany({ where: { userId, NOT: { sessionId: SESSION_ID } } });
        }
    });

    it('a farm the capped claim does not list is still asked for, and is where the person goes', async () => {
        // The claim stops at 50 farms; here it lists only OPEN, as a truncated
        // one would. STRICT is a real membership all the same.
        const owing = await refresh({
            ...baseToken(),
            memberships: [{ tenantId: OPEN, slug: OPEN, role: 'EDITOR' }],
            membershipsTruncated: true,
        });
        expect(owing.mfaPendingTenantIds).toEqual([STRICT]);
        expect(owing.mfaPending).toBe(true);
        const held = await personPage(owing);
        expect(new URL(held.headers.get('location')!).pathname).toBe(`/t/${STRICT}/auth/mfa`);

        await present(STRICT, strictSecret);
        const after = await refresh(owing);
        expect(after.mfaPendingTenantIds).toEqual([]);
        expect(after.mfaPending).toBe(false);
    });

    it('a farm left since the cookie was written no longer holds the person', async () => {
        const owing = await refresh(baseToken());
        expect(owing.mfaPendingTenantIds).toEqual([STRICT]);
        await prisma.tenantMembership.updateMany({ where: { userId, tenantId: STRICT }, data: { status: 'REMOVED' } });
        try {
            // The claim still lists STRICT; the database does not.
            const after = await refresh(owing);
            expect(after.mfaPendingTenantIds).toEqual([]);
            expect(after.mfaPending).toBe(false);
            expect((await personPage(after)).headers.get('location') ?? '').not.toContain('/auth/mfa');
        } finally {
            await prisma.tenantMembership.updateMany({ where: { userId, tenantId: STRICT }, data: { status: 'ACTIVE' } });
        }
    });

    it('a farm the Entra group gate holds the person out of owes no code, until the gate is off', async () => {
        const config = (enforceGroupGate: boolean) => ({
            aadTenantId: randomUUID(),
            clientId: randomUUID(),
            groupClaimMode: 'securityGroup',
            enforceGroupGate,
            allowedDomains: [],
        });
        await prisma.tenantIdentityProvider.create({
            data: { tenantId: STRICT, type: 'ENTRA_ID', name: 'Entra', isEnabled: true, configJson: config(true) },
        });
        await prisma.tenantEntraGroupMapping.create({ data: { tenantId: STRICT, aadGroupId: randomUUID(), role: 'READER' } });
        await prisma.tenantMembership.updateMany({ where: { userId, tenantId: STRICT }, data: { entraGateDeniedAt: new Date() } });
        try {
            // Held out of STRICT, so its code page is out of reach too: owing
            // a code there would only hold the person off their own pages.
            const held = await refresh(baseToken());
            expect(held.mfaPendingTenantIds).toEqual([]);
            expect(held.mfaPending).toBe(false);
            expect((await personPage(held)).headers.get('location') ?? '').not.toContain('/auth/mfa');

            // A passkey counts in every farm, STRICT included once the gate lets
            // the person in, so adding one is still refused until STRICT's code
            // is presented on this session.
            const person = { requestId: 'r', userId, email: `${TAG}@example.test`, userSessionId: SESSION_ID, mfaPendingTenantIds: held.mfaPendingTenantIds as string[] };
            await expect(assertNoSecondFactorOwed(person)).rejects.toMatchObject({ code: 'MFA_REQUIRED' });
            await present(STRICT, strictSecret);
            await expect(assertNoSecondFactorOwed(person)).resolves.toBeUndefined();
            await prisma.userSession.updateMany({ where: { sessionId: SESSION_ID }, data: { mfaEnrollmentIds: [] } });

            // Control: the same stamp with the gate switched off holds nobody,
            // so STRICT asks for its code again on the next pass.
            await prisma.tenantIdentityProvider.updateMany({ where: { tenantId: STRICT }, data: { configJson: config(false) } });
            const open = await refresh(held);
            expect(open.mfaPendingTenantIds).toEqual([STRICT]);
            expect(open.mfaPending).toBe(true);
        } finally {
            await prisma.tenantMembership.updateMany({ where: { userId, tenantId: STRICT }, data: { entraGateDeniedAt: null } });
            await prisma.tenantEntraGroupMapping.deleteMany({ where: { tenantId: STRICT } });
            await prisma.tenantIdentityProvider.deleteMany({ where: { tenantId: STRICT } });
        }
    });

    it('a code on the PRIMARY does not release it — which is why the old target looped', async () => {
        // Enrolled on the primary only so the old page had something to accept.
        const openSecret = generateTotpSecret();
        await prisma.userMfaEnrollment.create({
            data: {
                userId,
                tenantId: OPEN,
                type: 'TOTP',
                secretEncrypted: encryptTotpSecret(openSecret, env.AUTH_SECRET!),
                isVerified: true,
                verifiedAt: new Date(),
            },
        });
        const owing = await refresh(baseToken());
        await present(OPEN, openSecret);

        const after = await refresh(owing);
        expect(after.mfaPendingTenantIds).toEqual([STRICT]);
        expect(after.mfaPending).toBe(true);
        // And the redirect still names STRICT, not the farm just cleared.
        const held = await personPage(after);
        expect(new URL(held.headers.get('location')!).pathname).toBe(`/t/${STRICT}/auth/mfa`);
    });
});
