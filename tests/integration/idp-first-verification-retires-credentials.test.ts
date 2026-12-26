/**
 * The first proof of an address retires what was attached before it.
 *
 * Registration needs no credential, so a password on an unverified row belongs
 * to whoever typed it. These cases run the real `signIn` + `jwt` callbacks and
 * the real Apple route against the database, and ask the password chokepoint
 * the only question that matters: does the earlier password still work?
 *
 * Each has its control: an account that was ALREADY verified keeps its
 * password when a provider is linked, so the rule is about the order of proof
 * rather than about linking.
 */
import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';

const verifyAppleIdentityToken = jest.fn();
jest.mock('@/lib/auth/apple', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/lib/auth/apple'),
    verifyAppleIdentityToken: (...a: unknown[]) => verifyAppleIdentityToken(...a),
}));
jest.mock('next-auth/jwt', () => ({
    encode: async () => 'encoded',
    getToken: async () => null,
}));

import { DB_AVAILABLE } from './db-helper';
import { authOptions } from '@/auth';
import { POST as appleSignIn } from '@/app/api/auth/native/apple/route';
import { authenticateWithPassword } from '@/lib/auth/credentials';
import { hashPassword } from '@/lib/auth/passwords';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const EARLIER_PASSWORD = 'Synthetic-Earlier-Pass-9!'; // pragma: allowlist secret -- synthetic fixture for a user this suite creates
const userIds: string[] = [];

async function passwordAccount(verified: boolean) {
    const email = `idpfirst-${randomUUID()}@example.test`;
    const user = await prisma.user.create({
        data: {
            email,
            passwordHash: await hashPassword(EARLIER_PASSWORD),
            emailVerified: verified ? new Date('2026-01-01T00:00:00Z') : null,
            acceptedTermsAt: new Date(),
            acceptedTermsVersion: 'synthetic',
            ageConfirmedAt: new Date(),
        },
        select: { id: true },
    });
    userIds.push(user.id);
    await prisma.passkeyCredential.create({
        data: {
            userId: user.id,
            credentialId: randomUUID(),
            publicKey: Buffer.from('synthetic'),
            transports: [],
            deviceType: 'singleDevice',
        },
    });
    await prisma.userSession.create({
        data: {
            sessionId: randomUUID(),
            userId: user.id,
            expiresAt: new Date(Date.now() + 86_400_000),
        },
    });
    return { id: user.id, email };
}

async function googleSignIn(who: { id: string; email: string }): Promise<void> {
    const account = {
        provider: 'google',
        type: 'oauth' as const,
        providerAccountId: `google-${randomUUID()}`,
    };
    // A first-time OAuth `user.id` is the provider's subject, as next-auth
    // passes it to `signIn`; the persisted id is what `jwt` receives.
    const allowed = await authOptions.callbacks!.signIn!({
        user: { id: account.providerAccountId, email: who.email },
        account,
        profile: { email_verified: true },
    } as never);
    expect(allowed).toBe(true);
    await authOptions.callbacks!.jwt!({
        token: { email: who.email },
        user: { id: who.id, email: who.email },
        account,
        profile: { email_verified: true },
        trigger: 'signIn',
    } as never);
}

function appleSignInAs(email: string, emailVerified: boolean): Promise<Response> {
    verifyAppleIdentityToken.mockResolvedValue({
        ok: true,
        identity: { appleUserId: `apple-${randomUUID()}`, email, emailVerified, isPrivateRelay: false },
    });
    return appleSignIn(
        new NextRequest('http://localhost/api/auth/native/apple', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.31' },
            body: JSON.stringify({ identityToken: 't', nonce: 'n' }),
        }) as never,
        {} as never,
    ) as Promise<Response>;
}

async function state(userId: string) {
    const user = await prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
            passwordHash: true, emailVerified: true, acceptedTermsAt: true, ageConfirmedAt: true, sessionVersion: true,
        },
    });
    const [passkeys, earlierSessions, accounts] = await Promise.all([
        prisma.passkeyCredential.count({ where: { userId } }),
        prisma.userSession.count({
            where: { userId, revokedReason: 'security:address-first-verified' },
        }),
        prisma.account.count({ where: { userId } }),
    ]);
    return { ...user, passkeys, earlierSessions, accounts };
}

describeFn('the first provider proof of an address', () => {
    beforeAll(() => {
        // No Upstash in the test environment: `memory` skips its retries,
        // which otherwise outlast the case.
        process.env.RATE_LIMIT_MODE = 'memory';
    });

    afterAll(async () => {
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    });

    it.each([
        ['Google in the browser', googleSignIn],
        ['Apple on the phone', async (who: { email: string }) => {
            expect((await appleSignInAs(who.email, true)).status).toBe(200);
        }],
    ])('%s: an earlier password stops working on an UNVERIFIED account', async (_l, signIn) => {
        const who = await passwordAccount(false);
        await signIn(who);

        const after = await state(who.id);
        expect(after.accounts).toBe(1); // control: the sign-in did link
        expect(after.emailVerified).toBeInstanceOf(Date);
        expect(after.passwordHash).toBeNull();
        expect(after.sessionVersion).toBe(1);
        expect(after.earlierSessions).toBe(1);
        expect(after.passkeys).toBe(0);
        // Declarations made before the proof are asked for again.
        expect(after.acceptedTermsAt).toBeNull();
        expect(after.ageConfirmedAt).toBeNull();
        expect((await authenticateWithPassword({ email: who.email, password: EARLIER_PASSWORD })).ok).toBe(false);
    });

    it.each([
        ['Google in the browser', googleSignIn],
        ['Apple on the phone', async (who: { email: string }) => {
            expect((await appleSignInAs(who.email, true)).status).toBe(200);
        }],
    ])('%s: a VERIFIED account keeps its password, passkey and sessions', async (_l, signIn) => {
        const who = await passwordAccount(true);
        await signIn(who);

        const after = await state(who.id);
        expect(after.accounts).toBe(1);
        expect(after.emailVerified).toEqual(new Date('2026-01-01T00:00:00Z'));
        expect(after.sessionVersion).toBe(0);
        expect(after.earlierSessions).toBe(0);
        expect(after.passkeys).toBe(1);
        expect(after.acceptedTermsAt).toBeInstanceOf(Date);
        expect((await authenticateWithPassword({ email: who.email, password: EARLIER_PASSWORD })).ok).toBe(true);
    });

    it('Apple never links to an existing account on an address it does not vouch for', async () => {
        const who = await passwordAccount(true);
        const res = await appleSignInAs(who.email, false);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'invalid_grant' });
        expect((await state(who.id)).accounts).toBe(0);
    });
});
