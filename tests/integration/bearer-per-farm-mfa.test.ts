/**
 * #3199 part 2 — a native bearer session is held per FARM, from the database.
 *
 * `mfaPendingTenantIds` was produced only by the cookie `jwt` callback, so a
 * bearer never carried it and every farm read as "nothing owed" for the life
 * of the session: a member of a second farm whose policy is REQUIRED reached
 * it on the phone without that farm's factor, and a farm that turned MFA on
 * after the session was minted stayed open to it for as long as the app kept
 * refreshing.
 *
 * `resolveBearerSession` resolves the list per request from the factors the
 * SESSION presented, recorded on its own `UserSession` row, which every refresh
 * keeps. These cases run that against real rows: the request headers, the
 * token decoder and the session shaper are the only doubles.
 */
import { randomUUID } from 'crypto';

import { DB_AVAILABLE } from './db-helper';

const mockHeaders = new Map<string, string>([['authorization', 'Bearer test-token']]);
jest.mock('next/headers', () => ({
    headers: async () => ({
        get: (k: string) => mockHeaders.get(k.toLowerCase()) ?? null,
        entries: () => mockHeaders.entries(),
        [Symbol.iterator]: () => mockHeaders.entries(),
    }),
}));

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({ getToken: (...a: unknown[]) => getToken(...a) }));

// The shaper copies the claims through, as the real session callback does for
// the field under test; the assertion is on what reached it.
jest.mock('@/auth', () => ({
    authOptions: {
        callbacks: {
            session: async ({ session, token }: { session: Record<string, unknown>; token: Record<string, unknown> }) => ({
                ...session,
                mfaPendingTenantIds: token.mfaPendingTenantIds,
            }),
        },
    },
}));

import { prisma } from '@/lib/prisma';
import { resolveBearerSession } from '@/lib/auth/native/bearer-principal';
import { recordNewSession, recordSecondFactor } from '@/lib/security/session-tracker';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `bpfm-${randomUUID().slice(0, 8)}`;
const OPEN_FARM = `${TAG}-open`; // MFA off — the primary farm
const STRICT_FARM = `${TAG}-strict`; // MFA REQUIRED
let userId = '';
let strictEnrollmentId = '';

async function signIn(opts: { mfaEnrollmentIds?: string[]; mfaByPasskey?: boolean } = {}): Promise<string> {
    const recorded = await recordNewSession({
        userId,
        tenantId: OPEN_FARM,
        expiresAt: new Date(Date.now() + 86_400_000),
        ...opts,
    });
    return recorded.sessionId;
}

const presentStrictFactor = (sessionId: string) =>
    recordSecondFactor({ sessionId, userId, enrollmentId: strictEnrollmentId });

function presentBearer(sessionId: string): void {
    getToken.mockResolvedValue({
        sub: userId,
        userId,
        userSessionId: sessionId,
        mfaPending: false,
        memberships: [
            { slug: OPEN_FARM, role: 'OWNER', tenantId: OPEN_FARM },
            { slug: STRICT_FARM, role: 'EDITOR', tenantId: STRICT_FARM },
        ],
    });
}

async function pendingFor(sessionId: string): Promise<string[] | undefined | null> {
    presentBearer(sessionId);
    const session = (await resolveBearerSession()) as { mfaPendingTenantIds?: string[] } | null;
    return session === null ? null : session.mfaPendingTenantIds;
}

describeFn('a bearer session is held per farm, from the database (#3199)', () => {
    beforeAll(async () => {
        for (const id of [OPEN_FARM, STRICT_FARM]) {
            await prisma.tenant.upsert({ where: { id }, update: {}, create: { id, name: id, slug: id } });
        }
        const email = `${TAG}@example.test`;
        userId = (await prisma.user.create({ data: { email, name: 'Bearer MFA' }, select: { id: true } })).id;
        // Which farms owe is read from real memberships (#3798), not the
        // claim. EDITOR, so the last-OWNER trigger does not refuse cleanup.
        await prisma.tenantMembership.createMany({
            data: [
                { tenantId: OPEN_FARM, userId, role: 'EDITOR', status: 'ACTIVE' },
                { tenantId: STRICT_FARM, userId, role: 'EDITOR', status: 'ACTIVE' },
            ],
        });
        await prisma.tenantSecuritySettings.upsert({
            where: { tenantId: STRICT_FARM },
            update: { mfaPolicy: 'REQUIRED' },
            create: { tenantId: STRICT_FARM, mfaPolicy: 'REQUIRED' },
        });
        strictEnrollmentId = (await prisma.userMfaEnrollment.create({
            data: {
                userId,
                tenantId: STRICT_FARM,
                type: 'TOTP',
                secretEncrypted: 'synthetic-not-a-secret',
                isVerified: true,
                verifiedAt: new Date(),
            },
            select: { id: true },
        })).id;
    }, 60_000);

    afterAll(async () => {
        await prisma.userSession.deleteMany({ where: { userId } });
        await prisma.userMfaEnrollment.deleteMany({ where: { userId } });
        await prisma.tenantMembership.deleteMany({ where: { userId } });
        await prisma.tenantSecuritySettings.deleteMany({ where: { tenantId: STRICT_FARM } });
    });

    it('holds the REQUIRED farm when its factor was never presented — and only that farm', async () => {
        // Before #3199 this was `undefined`: the bearer carried no list, and
        // getTenantCtx read an absent list as "nothing owed".
        expect(await pendingFor(await signIn())).toEqual([STRICT_FARM]);
    });

    it('releases the farm for the session that presents its code, and for no other', async () => {
        const mine = await signIn();
        const other = await signIn();
        expect(await presentStrictFactor(mine)).toBe(true);
        // Twice is the same answer, not a refusal.
        expect(await presentStrictFactor(mine)).toBe(true);

        expect(await pendingFor(mine)).toEqual([]);
        expect(await pendingFor(other)).toEqual([STRICT_FARM]);
    });

    it('ignores the person-wide challenge time, which says nothing about this session', async () => {
        const sessionId = await signIn();
        await prisma.userMfaEnrollment.update({
            where: { id: strictEnrollmentId }, data: { lastChallengeAt: new Date(Date.now() + 1_000) },
        });
        expect(await pendingFor(sessionId)).toEqual([STRICT_FARM]);
    });

    it('counts a code presented at sign-in (the Apple ticket) and a passkey', async () => {
        expect(await pendingFor(await signIn({ mfaEnrollmentIds: [strictEnrollmentId] }))).toEqual([]);
        expect(await pendingFor(await signIn({ mfaByPasskey: true }))).toEqual([]);
    });

    it('a farm that turns MFA on after sign-in holds the bearer from the next request', async () => {
        await prisma.tenantSecuritySettings.update({ where: { tenantId: STRICT_FARM }, data: { mfaPolicy: 'DISABLED' } });
        const sessionId = await signIn();
        expect(await pendingFor(sessionId)).toEqual([]); // control: policy off, nothing owed

        await prisma.tenantSecuritySettings.update({ where: { tenantId: STRICT_FARM }, data: { mfaPolicy: 'REQUIRED' } });
        expect(await pendingFor(sessionId)).toEqual([STRICT_FARM]);
    });

    it('records nothing on a session that is revoked, or is somebody else\'s', async () => {
        const sessionId = await signIn();
        expect(await recordSecondFactor({ sessionId, userId: 'somebody-else', enrollmentId: strictEnrollmentId })).toBe(false);
        await prisma.userSession.update({ where: { sessionId }, data: { revokedAt: new Date() } });
        expect(await presentStrictFactor(sessionId)).toBe(false);
    });

    it('still refuses a revoked session outright', async () => {
        const sessionId = await signIn();
        await prisma.userSession.update({ where: { sessionId }, data: { revokedAt: new Date() } });
        expect(await pendingFor(sessionId)).toBeNull();
    });
});
