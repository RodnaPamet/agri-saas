/**
 * Passkeys (#3478) against a real database and SimpleWebAuthn's REAL
 * verification, with a software passkey standing in for the phone. Each
 * refusal is paired with the same operation done right, because a suite of
 * only refusals is satisfied by code that refuses everything.
 */
jest.mock('@/lib/auth/app-base-url', () => ({
    getAppBaseUrl: () => 'https://app.agrent.test',
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import {
    finishPasskeyRegistration,
    listPasskeys,
    removePasskey,
    startPasskeyRegistration,
    startPasskeySignIn,
    verifyPasskeySignIn,
} from '@/app-layer/usecases/passkeys';
import { setEmailProvider, StubEmailProvider } from '@/lib/mailer';
import { hashForLookup } from '@/lib/security/encryption';
import { FLAG_UP, newSoftPasskey, softAssertion, softRegistration, type SoftPasskey } from '../helpers/soft-authenticator';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const RP = { rpID: 'app.agrent.test', origin: 'https://app.agrent.test' };
const ALICE = `u-passkey-alice-${randomUUID()}`;
const BOB = `u-passkey-bob-${randomUUID()}`;

async function addPasskey(userId: string, key: SoftPasskey = newSoftPasskey()) {
    const { challengeId, options } = await startPasskeyRegistration(userId);
    const view = await finishPasskeyRegistration(userId, {
        challengeId,
        response: softRegistration(key, { challenge: options.challenge, ...RP }),
        name: 'iPhone',
    });
    return { key, view };
}

async function signIn(key: SoftPasskey, opts: { flags?: number; origin?: string } = {}) {
    const { challengeId, options } = await startPasskeySignIn();
    key.counter += 1;
    const response = softAssertion(key, { challenge: options.challenge, ...RP, ...opts });
    return { challengeId, response, result: await verifyPasskeySignIn({ challengeId, response }) };
}

describeFn('passkeys (#3478)', () => {
    beforeAll(async () => {
        await prisma.$connect();
        for (const id of [ALICE, BOB]) {
            const email = `${id}@example.test`;
            await prisma.user.create({ data: { id, email, emailHash: hashForLookup(email), name: 'Тест' } });
        }
    });

    afterAll(async () => {
        await prisma.user.deleteMany({ where: { id: { in: [ALICE, BOB] } } });
        setEmailProvider(new StubEmailProvider());
        await prisma.$disconnect();
    });

    it('adds a passkey for the signed-in person and lists it', async () => {
        const { view } = await addPasskey(ALICE);
        expect(view.name).toBe('iPhone');
        const mine = await listPasskeys(ALICE);
        expect(mine.map((p) => p.id)).toContain(view.id);
        expect(await listPasskeys(BOB)).toEqual([]);
    }, 60_000);

    it('signs that person in, and moves the counter and lastUsedAt', async () => {
        const { key, view } = await addPasskey(ALICE);
        const { result } = await signIn(key);
        expect(result).toEqual({ userId: ALICE });
        const row = await prisma.passkeyCredential.findUniqueOrThrow({ where: { id: view.id } });
        expect(Number(row.counter)).toBe(key.counter);
        expect(row.lastUsedAt).not.toBeNull();
    }, 60_000);

    it('refuses a replayed assertion — the challenge is spent by the first use', async () => {
        const { key } = await addPasskey(ALICE);
        const { challengeId, response, result } = await signIn(key);
        expect(result).toEqual({ userId: ALICE }); // the control
        expect(await verifyPasskeySignIn({ challengeId, response })).toBeNull();
    }, 60_000);

    it('refuses a sign-in without user verification — a passkey counts as 2FA only with it', async () => {
        const { key } = await addPasskey(ALICE);
        expect((await signIn(key, { flags: FLAG_UP })).result).toBeNull();
        expect((await signIn(key)).result).toEqual({ userId: ALICE }); // the same key, verified
    }, 60_000);

    it('refuses an assertion made for another site', async () => {
        const { key } = await addPasskey(ALICE);
        expect((await signIn(key, { origin: 'https://evil.example' })).result).toBeNull();
    }, 60_000);

    it('refuses a passkey nobody added, and a forged signature, the same way', async () => {
        expect((await signIn(newSoftPasskey())).result).toBeNull();

        const { key } = await addPasskey(ALICE);
        const { challengeId, options } = await startPasskeySignIn();
        key.counter += 1;
        const forged = softAssertion({ ...key, privateKey: newSoftPasskey().privateKey }, { challenge: options.challenge, ...RP });
        expect(await verifyPasskeySignIn({ challengeId, response: forged })).toBeNull();
    }, 60_000);

    it("refuses to finish a registration on someone else's challenge", async () => {
        const { challengeId, options } = await startPasskeyRegistration(ALICE);
        await expect(
            finishPasskeyRegistration(BOB, {
                challengeId,
                response: softRegistration(newSoftPasskey(), { challenge: options.challenge, ...RP }),
            }),
        ).rejects.toMatchObject({ code: 'PASSKEY_CHALLENGE_INVALID' });
    }, 60_000);

    it('refuses to register the same passkey on a second account', async () => {
        const { key } = await addPasskey(ALICE);
        const { challengeId, options } = await startPasskeyRegistration(BOB);
        await expect(
            finishPasskeyRegistration(BOB, { challengeId, response: softRegistration(key, { challenge: options.challenge, ...RP }) }),
        ).rejects.toMatchObject({ code: 'PASSKEY_ALREADY_ADDED' });
    }, 60_000);

    it("removes my own passkey, and answers a stranger's as not found", async () => {
        const { key, view } = await addPasskey(ALICE);
        await expect(removePasskey(BOB, view.id)).rejects.toMatchObject({ code: 'PASSKEY_NOT_FOUND' });
        expect((await listPasskeys(ALICE)).map((p) => p.id)).toContain(view.id);
        await removePasskey(ALICE, view.id);
        expect((await listPasskeys(ALICE)).map((p) => p.id)).not.toContain(view.id);
        expect((await signIn(key)).result).toBeNull(); // a removed passkey signs nobody in
    }, 60_000);

    it('tells the owner of every change, in their language, and nobody of a refused one', async () => {
        const outbox = new StubEmailProvider();
        setEmailProvider(outbox);
        const { view } = await addPasskey(ALICE); // Bulgarian is the column default
        await expect(removePasskey(BOB, view.id)).rejects.toMatchObject({ code: 'PASSKEY_NOT_FOUND' });
        await prisma.user.update({ where: { id: ALICE }, data: { uiLanguage: 'en' } });
        await removePasskey(ALICE, view.id);

        expect(outbox.sentMessages.map((m) => [m.to, m.subject])).toEqual([
            [`${ALICE}@example.test`, 'Към акаунта Ви беше добавен passkey'],
            [`${ALICE}@example.test`, 'A passkey was removed from your account'],
        ]);
        expect(outbox.sentMessages[0]!.html).toContain('https://app.agrent.test/account/security');
    }, 60_000);

    it('a mail that cannot be sent does not undo the change', async () => {
        setEmailProvider({ send: async () => { throw new Error('mailer down'); } });
        const { view } = await addPasskey(BOB);
        expect((await listPasskeys(BOB)).map((p) => p.id)).toContain(view.id);
    }, 60_000);
});
