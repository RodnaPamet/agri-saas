/**
 * Passkey changes ask for a recent sign-in, like the other sign-in methods
 * (#3741). The real routes, a real database and real WebAuthn verification;
 * only the session lookup is replaced.
 */
jest.mock('@/lib/auth/app-base-url', () => ({ getAppBaseUrl: () => 'https://app.agrent.test' }));
const auth = jest.fn();
jest.mock('@/auth', () => ({ auth: () => auth() }));

import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';

import { DELETE as disconnect } from '@/app/api/account/sign-in-methods/[provider]/route';
import { POST as connect } from '@/app/api/account/sign-in-methods/connect/route';
import { DELETE as remove } from '@/app/api/account/passkeys/[passkeyId]/route';
import { POST as finish } from '@/app/api/account/passkeys/route';
import { POST as options } from '@/app/api/account/passkeys/options/route';
import { prisma } from '@/lib/prisma';
import { hashForLookup } from '@/lib/security/encryption';

import { newSoftPasskey, softRegistration } from '../helpers/soft-authenticator';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const RP = { rpID: 'app.agrent.test', origin: 'https://app.agrent.test' };
const users: string[] = [];

const request = (path: string, method: string, body?: unknown) =>
    new NextRequest(`https://app.agrent.test${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
const params = <T extends object>(p: T) => ({ params: Promise.resolve(p) }) as never;

async function person() {
    const userId = `u-pk-recent-${randomUUID()}`;
    const email = `${userId}@example.test`;
    users.push(userId);
    await prisma.user.create({
        data: {
            id: userId, email, emailHash: hashForLookup(email), emailVerified: new Date(),
            accounts: { create: { type: 'oauth', provider: 'google', providerAccountId: randomUUID() } },
        },
    });
    return userId;
}

/** Be this person, in a session opened that many minutes ago. */
async function signedIn(userId: string, minutesAgo: number) {
    const sessionId = randomUUID();
    await prisma.userSession.create({
        data: {
            sessionId, userId,
            createdAt: new Date(Date.now() - minutesAgo * 60_000),
            expiresAt: new Date(Date.now() + 86_400_000),
        },
    });
    auth.mockResolvedValue({ user: { id: userId, userSessionId: sessionId }, userSessionId: sessionId });
}

const begin = () => options(request('/api/account/passkeys/options', 'POST', {}), params({}));
async function save(started: { challengeId: string; options: { challenge: string } }) {
    const response = softRegistration(newSoftPasskey(), { challenge: started.options.challenge, ...RP });
    return finish(request('/api/account/passkeys', 'POST', { challengeId: started.challengeId, response }), params({}));
}
const refusedAsOld = async (res: Response) => {
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('RECENT_SIGN_IN_REQUIRED');
};

describeFn('passkey changes ask for a recent sign-in', () => {
    beforeEach(() => jest.clearAllMocks());
    afterAll(async () => {
        await prisma.user.deleteMany({ where: { id: { in: users } } });
        await prisma.$disconnect();
    });

    it('a recent session adds and removes one', async () => {
        const me = await person();
        await signedIn(me, 14);
        const begun = await begin();
        expect(begun.status).toBe(200);
        const saved = await save(await begun.json());
        expect(saved.status).toBe(201);
        const { passkey } = await saved.json();
        const gone = await remove(request(`/api/account/passkeys/${passkey.id}`, 'DELETE'), params({ passkeyId: passkey.id }));
        expect(gone.status).toBe(200);
    });

    it('an old session changes nothing: no passkey added or removed, no provider added or removed', async () => {
        const me = await person();
        await signedIn(me, 1);
        const { passkey } = await (await save(await (await begin()).json())).json();
        // Asked for while recent, used from the old session below.
        const spare = await (await begin()).json();

        await signedIn(me, 60);
        await refusedAsOld(await begin());
        await refusedAsOld(await save(spare));
        await refusedAsOld(await remove(
            request(`/api/account/passkeys/${passkey.id}`, 'DELETE'), params({ passkeyId: passkey.id }),
        ));
        await refusedAsOld(await connect(
            request('/api/account/sign-in-methods/connect', 'POST', { provider: 'apple', client: 'web' }), params({}),
        ));
        await refusedAsOld(await disconnect(
            request('/api/account/sign-in-methods/google', 'DELETE'), params({ provider: 'google' }),
        ));

        expect(await prisma.passkeyCredential.count({ where: { userId: me } })).toBe(1);
        expect(await prisma.account.count({ where: { userId: me } })).toBe(1);
        expect(await prisma.signInLinkAttempt.count({ where: { userId: me } })).toBe(0);
    });

    it('lets a passkey the device has just made be saved, for the life of its challenge', async () => {
        const me = await person();
        await signedIn(me, 14);
        const [first, second] = [await (await begin()).json(), await (await begin()).json()];
        await signedIn(me, 19);
        expect((await save(first)).status).toBe(201);
        await signedIn(me, 21);
        await refusedAsOld(await save(second));
    });
});
