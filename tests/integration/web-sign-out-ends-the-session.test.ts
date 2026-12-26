/**
 * Signing out on the web ends the session row, not only the browser's cookie —
 * except where the phone app is signed in on that same row.
 *
 * Drives the real NextAuth event and then the real `jwt` callback with the
 * cookie as it was before, which is what a copy of it would present.
 */
import { randomUUID } from 'node:crypto';

import type { JWT } from 'next-auth/jwt';

import { DB_AVAILABLE } from './db-helper';
import { authOptions } from '@/auth';
import { issueRefreshToken } from '@/lib/auth/native/refresh-tokens';
import { prisma } from '@/lib/prisma';
import { TERMS_VERSION } from '@/lib/legal/terms';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const email = `wso-${randomUUID()}@example.test`;
let userId = '';

const jwt = (args: Record<string, unknown>) => authOptions.callbacks!.jwt!(args as never) as Promise<JWT>;
const signIn = () => jwt({ token: { email }, user: { id: userId, email }, account: { provider: 'credentials' } });
const signOut = (token: JWT) => authOptions.events!.signOut!({ token } as never);
/** A later read of the same cookie, as NextAuth does it. */
const present = (token: JWT) => jwt({ token: { ...token } });
const row = (token: JWT) =>
    prisma.userSession.findUniqueOrThrow({ where: { sessionId: token.userSessionId! }, select: { id: true, expiresAt: true, revokedAt: true, revokedReason: true } });

describeFn('web sign-out', () => {
    beforeAll(async () => {
        userId = (await prisma.user.create({
            data: { email, emailVerified: new Date(), acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION, accessGrantedAt: new Date(), ageConfirmedAt: new Date() },
            select: { id: true },
        })).id;
    }, 60_000);
    afterAll(async () => {
        await prisma.userSession.deleteMany({ where: { userId } });
    });

    it('ends that session, so its cookie is refused, and no other', async () => {
        const left = await signIn();
        const other = await signIn();
        expect((await present(left)).error).toBeUndefined(); // the control

        await signOut(left);

        expect(await row(left)).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'user:sign-out' });
        expect((await present(left)).error).toBe('SessionRevoked');
        expect((await present(other)).error).toBeUndefined();
    });

    it('leaves a row the phone app is signed in on, until the app is not', async () => {
        const shared = await signIn();
        const { id, expiresAt } = await row(shared);
        await issueRefreshToken({ userSessionRowId: id, userId, tenantId: null, sessionExpiresAt: expiresAt });

        await signOut(shared);
        expect((await row(shared)).revokedAt).toBeNull();

        await prisma.nativeRefreshToken.updateMany({ where: { userSessionId: id }, data: { revokedAt: new Date() } });
        await signOut(shared);
        expect((await row(shared)).revokedAt).not.toBeNull();
    });

    it('never throws: a cookie with no session, or one that is not there', async () => {
        await expect(signOut({ sub: userId } as JWT)).resolves.toBeUndefined();
        await expect(signOut({ sub: userId, userId, userSessionId: 'gone' } as JWT)).resolves.toBeUndefined();
    });
});
