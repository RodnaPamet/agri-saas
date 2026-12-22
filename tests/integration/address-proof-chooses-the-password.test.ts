/**
 * Proving an address never activates a password that was chosen before it.
 *
 * Both mailbox proofs are run against real rows, through the routes: the
 * emailed link and the sign-up code. Each asks the password chokepoint, with
 * the verification gate ON as in production, whether the earlier password
 * works and whether the one chosen after the proof does. The second half is
 * the control: "nothing works" would satisfy the first.
 */
import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';

jest.mock('@/lib/security/password-check', () => ({
    checkPasswordAgainstHIBP: async () => ({ breached: false }),
}));

import { DB_AVAILABLE } from './db-helper';
import { GET as openLink } from '@/app/api/auth/verify-email/route';
import { POST as resetPassword } from '@/app/api/auth/reset-password/route';
import { POST as registerVerify } from '@/app/api/auth/register/verify/route';
import { issueEmailVerification } from '@/lib/auth/email-verification';
import { issueEmailVerificationCode } from '@/lib/auth/email-verification-code';
import { authenticateWithPassword } from '@/lib/auth/credentials';
import { hashPassword } from '@/lib/auth/passwords';
import { setEmailProvider, StubEmailProvider } from '@/lib/mailer';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const EARLIER = 'Synthetic-Earlier-Pass-9!';
const CHOSEN = 'Synthetic-Chosen-Pass-7!';
const userIds: string[] = [];
const stub = new StubEmailProvider();

async function unverifiedAccount() {
    const email = `proof-${randomUUID()}@example.test`;
    const { id } = await prisma.user.create({
        data: {
            email,
            passwordHash: await hashPassword(EARLIER),
            acceptedTermsAt: new Date(),
            ageConfirmedAt: new Date(),
        },
        select: { id: true },
    });
    userIds.push(id);
    await prisma.userSession.create({
        data: { sessionId: randomUUID(), userId: id, expiresAt: new Date(Date.now() + 86_400_000) },
    });
    return { id, email };
}

const works = async (email: string, password: string) =>
    (await authenticateWithPassword({ email, password })).ok;

function postJson(url: string, body: unknown): NextRequest {
    return new NextRequest(`http://localhost${url}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.32' },
        body: JSON.stringify(body),
    });
}

const addPasskey = (userId: string) =>
    prisma.passkeyCredential.create({
        data: { userId, credentialId: randomUUID(), publicKey: Buffer.from([1]), deviceType: 'multiDevice' },
    });

/** Follow the emailed link; returns where it redirected. */
async function followLink(who: { id: string; email: string }): Promise<URL> {
    stub.sentMessages = [];
    await issueEmailVerification(who.email, { userId: who.id, flow: 'resend' });
    const raw = stub.sentMessages[0].text.match(/token=([a-f0-9]{64})/)![1];
    const res = await openLink(new NextRequest(`http://localhost/api/auth/verify-email?token=${raw}`));
    expect(res.status).toBe(302);
    return new URL(res.headers.get('location')!, 'http://localhost');
}

describeFn('proving an address', () => {
    beforeAll(() => {
        process.env.RATE_LIMIT_MODE = 'memory';
        process.env.AUTH_REQUIRE_EMAIL_VERIFICATION = '1';
        setEmailProvider(stub);
    });
    afterAll(async () => {
        delete process.env.AUTH_REQUIRE_EMAIL_VERIFICATION;
        await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    });

    it('the emailed link leads to choosing a password, and only the chosen one works', async () => {
        const who = await unverifiedAccount();
        await addPasskey(who.id);

        const to = await followLink(who);
        expect(to.pathname).toBe('/reset-password');
        // Opening the link alone activates nothing.
        expect(await works(who.email, EARLIER)).toBe(false);

        const res = await resetPassword(
            postJson('/api/auth/reset-password', { token: to.searchParams.get('token'), newPassword: CHOSEN }),
            { params: Promise.resolve({}) },
        );
        expect(res.status).toBe(200);

        expect(await works(who.email, EARLIER)).toBe(false);
        expect(await works(who.email, CHOSEN)).toBe(true);
        const row = await prisma.user.findUniqueOrThrow({
            where: { id: who.id },
            select: { emailVerified: true, acceptedTermsAt: true, ageConfirmedAt: true },
        });
        expect(row.emailVerified).toBeInstanceOf(Date);
        // Declared before the proof, so asked again.
        expect(row.acceptedTermsAt).toBeNull();
        expect(row.ageConfirmedAt).toBeNull();
        // Added before the proof, so not known to be this person's.
        expect(await prisma.passkeyCredential.count({ where: { userId: who.id } })).toBe(0);
        expect(await prisma.userSession.count({ where: { userId: who.id, revokedAt: null } })).toBe(0);
    });

    it('the sign-up code needs the password, and only the one sent with it works', async () => {
        const who = await unverifiedAccount();
        const code = await issueEmailVerificationCode(who.email);

        const without = await registerVerify(
            postJson('/api/auth/register/verify', { email: who.email, code }),
            { params: Promise.resolve({}) },
        );
        expect(without.status).toBe(400);
        expect(await works(who.email, EARLIER)).toBe(false);

        const withIt = await registerVerify(
            postJson('/api/auth/register/verify', { email: who.email, code, password: CHOSEN }),
            { params: Promise.resolve({}) },
        );
        expect(withIt.status).toBe(200);
        expect(await works(who.email, EARLIER)).toBe(false);
        expect(await works(who.email, CHOSEN)).toBe(true);
        expect(await prisma.userSession.count({ where: { userId: who.id, revokedAt: null } })).toBe(0);
    });

    it('a reset on an account already verified leaves its declarations alone', async () => {
        const who = await unverifiedAccount();
        const to = await followLink(who);
        const verifiedAt = new Date('2026-02-02T00:00:00Z');
        await prisma.user.update({ where: { id: who.id }, data: { emailVerified: verifiedAt } });
        await addPasskey(who.id);

        await resetPassword(
            postJson('/api/auth/reset-password', { token: to.searchParams.get('token'), newPassword: CHOSEN }),
            { params: Promise.resolve({}) },
        );
        const row = await prisma.user.findUniqueOrThrow({
            where: { id: who.id },
            select: { emailVerified: true, acceptedTermsAt: true },
        });
        expect(row.emailVerified).toEqual(verifiedAt);
        expect(row.acceptedTermsAt).toBeInstanceOf(Date);
        expect(await prisma.passkeyCredential.count({ where: { userId: who.id } })).toBe(1);
    });
});
