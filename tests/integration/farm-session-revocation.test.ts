/**
 * What a farm may end, and that what it ends is really over.
 *
 * Two farms, two people, real rows. The negative — a session started in
 * another farm survives — is asserted beside the positive for the SAME person,
 * and the positives go through the checks the two clients are held to:
 * `verifyAndTouchSession` (every web JWT pass and every bearer request) and
 * `rotateRefreshToken` (a phone's refresh). A row stamped with nothing reading
 * it would pass a test that only looked at the row.
 */
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE } from './db-helper';
import { hardDeleteTenants, prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import {
    revokeAllTenantSessions,
    revokeCurrentSession,
    revokeUserSessions,
} from '@/app-layer/usecases/session-security';
import { issueRefreshToken, rotateRefreshToken } from '@/lib/auth/native/refresh-tokens';
import { verifyAndTouchSession } from '@/lib/security/session-tracker';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('a farm ends its own sessions, not another farm’s', () => {
    let prisma: PrismaClient;
    const tag = randomUUID().slice(0, 8);
    const HERE = `rev-here-${tag}`;
    const OTHER = `rev-other-${tag}`;
    const ADMIN = `rev-admin-${tag}`;
    const BOTH = `rev-both-${tag}`; // member of both farms
    const ONLY = `rev-only-${tag}`; // member of this farm alone

    const ctx = () => makeRequestContext('ADMIN', { tenantId: HERE, userId: ADMIN });

    async function signIn(userId: string, tenantId: string | null) {
        const row = await prisma.userSession.create({
            data: {
                sessionId: randomUUID(),
                userId,
                tenantId,
                expiresAt: new Date(Date.now() + 86_400_000),
            },
        });
        const refresh = await issueRefreshToken({
            userSessionRowId: row.id,
            userId,
            tenantId,
            sessionExpiresAt: row.expiresAt,
        });
        return { sessionId: row.sessionId, refresh: refresh.raw };
    }
    const ended = async (s: { sessionId: string; refresh: string }) => ({
        web: (await verifyAndTouchSession(s.sessionId)).revoked,
        phone: !(await rotateRefreshToken(s.refresh)).ok,
    });
    const version = async (id: string) =>
        (await prisma.user.findUniqueOrThrow({ where: { id }, select: { sessionVersion: true } }))
            .sessionVersion;

    beforeAll(async () => {
        prisma = prismaTestClient();
        for (const id of [HERE, OTHER]) {
            await prisma.tenant.create({ data: { id, name: id, slug: id } });
        }
        for (const id of [ADMIN, BOTH, ONLY]) {
            await prisma.user.create({ data: { id, email: `${id}@example.test` } });
            await prisma.tenantMembership.create({
                data: { tenantId: HERE, userId: id, role: id === ADMIN ? 'ADMIN' : 'EDITOR' },
            });
        }
        await prisma.tenantMembership.create({
            data: { tenantId: OTHER, userId: BOTH, role: 'EDITOR' },
        });
    });

    beforeEach(async () => {
        await prisma.userSession.deleteMany({ where: { userId: { in: [ADMIN, BOTH, ONLY] } } });
    });

    afterAll(async () => {
        await prisma.userSession.deleteMany({ where: { userId: { in: [ADMIN, BOTH, ONLY] } } });
        await hardDeleteTenants(prisma, [HERE, OTHER]);
        await prisma.$disconnect();
    });

    it('revoking a member ends their session here and leaves the one in their other farm', async () => {
        const here = await signIn(BOTH, HERE);
        const other = await signIn(BOTH, OTHER);
        const colleague = await signIn(ONLY, HERE);
        const before = await version(BOTH);

        const result = await revokeUserSessions(ctx(), BOTH);

        expect(result.sessionsRevoked).toBe(1);
        expect(await ended(here)).toEqual({ web: true, phone: true });
        expect(await ended(other)).toEqual({ web: false, phone: false });
        expect(await ended(colleague)).toEqual({ web: false, phone: false });
        // The counter every farm reads: moving it would end `other` too.
        expect(await version(BOTH)).toBe(before);
    });

    it('ends every session of a person who belongs to no other farm, whatever farm it carries', async () => {
        const here = await signIn(ONLY, HERE);
        const beforeAnyFarm = await signIn(ONLY, null);

        await revokeUserSessions(ctx(), ONLY);

        expect(await ended(here)).toEqual({ web: true, phone: true });
        expect(await ended(beforeAnyFarm)).toEqual({ web: true, phone: true });
    });

    it('revoke-all applies the same rule to every member', async () => {
        const here = await signIn(BOTH, HERE);
        const other = await signIn(BOTH, OTHER);
        const only = await signIn(ONLY, null);

        const result = await revokeAllTenantSessions(ctx());

        expect(result).toEqual({ usersAffected: 3, sessionsRevoked: 2 });
        expect(await ended(here)).toEqual({ web: true, phone: true });
        expect(await ended(only)).toEqual({ web: true, phone: true });
        expect(await ended(other)).toEqual({ web: false, phone: false });
    });

    it('a person revoking their OWN sessions still reaches every farm', async () => {
        const before = await version(BOTH);
        await revokeCurrentSession(makeRequestContext('EDITOR', { tenantId: HERE, userId: BOTH }));
        expect(await version(BOTH)).toBe(before + 1);
    });
});
