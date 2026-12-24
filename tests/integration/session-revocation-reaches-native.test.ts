/**
 * Revoking a person's sessions ends the phone's, and a web session cannot
 * renew itself past it.
 *
 * A native session is checked by its `UserSession` row and nothing else, so
 * these run the real usecases, then ask the refresh route and the bearer
 * resolver whether the phone is still signed in. The control in each is the
 * same phone BEFORE the revocation, and a bystander after it.
 */
import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';

const getToken = jest.fn();
jest.mock('next-auth/jwt', () => ({
    ...jest.requireActual<Record<string, unknown>>('next-auth/jwt'),
    getToken: (...a: unknown[]) => getToken(...a),
}));
jest.mock('next/headers', () => ({
    headers: async () => new Map([['authorization', 'Bearer synthetic']]),
    cookies: async () => ({ get: () => undefined }),
}));

import { DB_AVAILABLE } from './db-helper';
import { authOptions } from '@/auth';
import { POST as refresh } from '@/app/api/auth/token/refresh/route';
import {
    revokeAllTenantSessions,
    revokeCurrentSession,
    revokeUserSessions,
} from '@/app-layer/usecases/session-security';
import { resolveBearerSession } from '@/lib/auth/native/bearer-principal';
import { issueRefreshToken } from '@/lib/auth/native/refresh-tokens';
import { prisma } from '@/lib/prisma';
import { makeRequestContext } from '../helpers/make-context';
import { TERMS_VERSION } from '@/lib/legal/terms';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TENANT = `srn-${randomUUID().slice(0, 8)}`;
const userIds: string[] = [];

async function memberWithPhone(inTenant = true) {
    const email = `srn-${randomUUID()}@example.test`;
    const user = await prisma.user.create({ data: { email, acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION }, select: { id: true } });
    userIds.push(user.id);
    if (inTenant) {
        await prisma.tenantMembership.create({
            data: { tenantId: TENANT, userId: user.id, role: 'EDITOR', status: 'ACTIVE' },
        });
    }
    const expiresAt = new Date(Date.now() + 86_400_000);
    const session = await prisma.userSession.create({
        data: { sessionId: randomUUID(), userId: user.id, tenantId: inTenant ? TENANT : null, expiresAt },
        select: { id: true, sessionId: true },
    });
    const { raw } = await issueRefreshToken({
        userSessionRowId: session.id, userId: user.id, tenantId: null, sessionExpiresAt: expiresAt,
    });
    return { id: user.id, email, sessionId: session.sessionId, refreshToken: raw };
}

type Member = Awaited<ReturnType<typeof memberWithPhone>>;

async function phoneIsSignedIn(m: Member): Promise<{ bearer: boolean; refresh: number }> {
    getToken.mockResolvedValue({ sub: m.id, userId: m.id, userSessionId: m.sessionId, memberships: [] });
    const bearer = (await resolveBearerSession()) !== null;
    const res = await refresh(
        new NextRequest('http://localhost/api/auth/token/refresh', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.33' },
            body: JSON.stringify({ refreshToken: m.refreshToken }),
        }),
        { params: Promise.resolve({}) },
    );
    return { bearer, refresh: res.status };
}

describeFn('session revocation reaches a native session', () => {
    beforeAll(async () => {
        await prisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
    });
    afterAll(async () => {
        await prisma.tenantMembership.deleteMany({ where: { tenantId: TENANT } });
        // The users stay: the append-only audit rows this suite wrote name them.
        await prisma.userSession.deleteMany({ where: { userId: { in: userIds } } });
    });

    const admin = () => makeRequestContext('ADMIN', { tenantId: TENANT, userId: userIds[0] });

    it.each<[string, (m: Member) => Promise<unknown>]>([
        ['an admin revoking one member', (m) => revokeUserSessions(admin(), m.id)],
        ['a person revoking their own', (m) =>
            revokeCurrentSession(makeRequestContext('EDITOR', { tenantId: TENANT, userId: m.id }))],
        ['an admin revoking the whole farm', () => revokeAllTenantSessions(admin())],
    ])('%s', async (_label, revoke) => {
        const target = await memberWithPhone();
        const bystander = await memberWithPhone(false);

        await revoke(target);

        expect(await phoneIsSignedIn(target)).toEqual({ bearer: false, refresh: 401 });
        // Control: somebody outside the revocation keeps their phone, so the
        // refusals above are the revocation rather than a broken fixture.
        expect(await phoneIsSignedIn(bystander)).toEqual({ bearer: true, refresh: 200 });
    });

    it('a web session re-reading its claims does not adopt the version that revoked it', async () => {
        const m = await memberWithPhone();
        // No session row on the token: the counter is the only thing left to
        // stop a cookie whose row was never recorded.
        const minted = { email: m.email, userId: m.id, sessionVersion: 0, sessionVersionCheckedAt: Date.now() };
        const update = () =>
            authOptions.callbacks!.jwt!({ token: { ...minted }, trigger: 'update' } as never) as Promise<{
                error?: string;
                memberships?: unknown[];
            }>;

        // Control: before the revocation the same call succeeds and re-reads.
        const before = await update();
        expect(before.error).toBeUndefined();
        expect(before.memberships).toHaveLength(1);

        // Their own act: only the person moves the counter, a farm never does.
        await revokeCurrentSession(makeRequestContext('EDITOR', { tenantId: TENANT, userId: m.id }));
        expect((await update()).error).toBe('SessionRevoked');
    });
});
