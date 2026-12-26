/**
 * What the phone sends: a bearer and no cookie. The bearer session carries no
 * address on purpose, so the three routes that need the caller's own one read
 * it from the caller's row (#3842).
 *
 * The token is really minted and really decoded, and the routes are the
 * exported handlers over real rows. Only `next/headers`, which needs a running
 * server, is stood in for.
 */
import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';
import { encode } from 'next-auth/jwt';

const mockHeaders = new Map<string, string>();
jest.mock('next/headers', () => ({
    headers: async () => new Headers([...mockHeaders]),
    cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

import { DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { tokenOf } from '../helpers/invite-token';
import { auth, buildSessionClaims } from '@/auth';
import { POST as createFarm } from '@/app/api/me/farms/route';
import { GET as previewInvite, POST as acceptInvite } from '@/app/api/invites/[token]/route';
import { GET as previewOrgInvite, POST as acceptOrgInvite } from '@/app/api/org/invite/[token]/route';
import { createInviteToken } from '@/app-layer/usecases/tenant-invites';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import { createOrgInviteToken } from '@/app-layer/usecases/org-invites';
import type { OrgContext } from '@/app-layer/types';
import { invalidateFlagCache } from '@/lib/feature-flags';
import { prisma } from '@/lib/prisma';
import { TERMS_VERSION } from '@/lib/legal/terms';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `bse-${randomUUID().slice(0, 8)}`;
const SECRET = process.env.AUTH_SECRET!;

async function onThePhone() {
    const email = `${TAG}-${randomUUID().slice(0, 6)}@example.test`;
    const user = await prisma.user.create({
        data: { email, acceptedTermsAt: new Date(), acceptedTermsVersion: TERMS_VERSION, accessGrantedAt: new Date(), ageConfirmedAt: new Date() },
        select: { id: true },
    });
    const { sessionId } = await prisma.userSession.create({
        data: { sessionId: randomUUID(), userId: user.id, tenantId: null, expiresAt: new Date(Date.now() + 86_400_000) },
        select: { sessionId: true },
    });
    const claims = await buildSessionClaims({ userId: user.id, tenantId: null, userSessionId: sessionId, mfa: 'evaluate' });
    mockHeaders.set('authorization', `Bearer ${await encode({ token: claims!, secret: SECRET })}`);
    return { id: user.id, email };
}

const json = (path: string, body?: unknown) =>
    new NextRequest(`http://localhost${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.42' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
const at = (token: string) => ({ params: Promise.resolve({ token }) });

describeFn('a phone session, which carries no address', () => {
    let farmId = '';
    let ownerId = '';
    let organizationId = '';

    beforeAll(async () => {
        await prisma.featureFlag.upsert({
            where: { key: 'social.farm-registration' },
            update: { enabled: true, cohorts: [] },
            create: { key: 'social.farm-registration', enabled: true, description: TAG },
        });
        await invalidateFlagCache();
        const made = await createTenantWithOwner({
            name: TAG, slug: TAG, ownerEmail: `${TAG}-owner@example.test`, requestId: TAG,
        });
        farmId = made.tenant.id;
        ownerId = made.ownerUserId;
        organizationId = (await prisma.organization.create({ data: { name: TAG, slug: TAG } })).id;
    });
    beforeEach(() => mockHeaders.clear());

    it('creates a farm the person owns, on their own account', async () => {
        const me = await onThePhone();
        // The premise: without it this would pass on the old code too.
        expect((await auth())?.user).toMatchObject({ id: me.id, email: '' });
        const usersBefore = await prisma.user.count();

        const res = await createFarm(json('/api/me/farms', { name: `Farm ${TAG}` }), at(''));
        const body = await res.json();
        expect({ status: res.status, code: body.error?.code }).toEqual({ status: 201, code: undefined });

        const owners = await prisma.tenantMembership.findMany({
            where: { tenantId: body.farm.id }, select: { userId: true, role: true },
        });
        expect(owners).toEqual([{ userId: me.id, role: 'OWNER' }]);
        expect(await prisma.user.count()).toBe(usersBefore);
    });

    it('is still refused when the account has no address of its own', async () => {
        const me = await onThePhone();
        await prisma.user.update({ where: { id: me.id }, data: { email: '' } });
        const res = await createFarm(json('/api/me/farms', { name: `Farm ${TAG}` }), at(''));
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe('ACCOUNT_HAS_NO_EMAIL');
    });

    it('is refused with no session at all', async () => {
        const res = await createFarm(json('/api/me/farms', { name: `Farm ${TAG}` }), at(''));
        expect(res.status).toBe(401);
    });

    it('accepts the farm invitation sent to that person, and nobody else\'s', async () => {
        const invite = async (email: string) =>
            tokenOf((await createInviteToken(
                makeRequestContext('OWNER', { tenantId: farmId, userId: ownerId, tenantSlug: TAG }),
                { email, role: 'EDITOR' },
            )).url);

        const me = await onThePhone();
        const mine = await invite(me.email);
        const preview = await previewInvite(json(`/api/invites/${mine}`), at(mine));
        expect((await preview.json()).matchesSession).toBe(true);
        const res = await acceptInvite(json(`/api/invites/${mine}`, {}), at(mine));
        expect(res.status).toBe(200);
        expect(await prisma.tenantMembership.count({ where: { tenantId: farmId, userId: me.id } })).toBe(1);

        const theirs = await invite(`${TAG}-other@example.test`);
        const stranger = await onThePhone();
        const refused = await acceptInvite(json(`/api/invites/${theirs}`, {}), at(theirs));
        expect(refused.status).toBe(403);
        expect(await prisma.tenantMembership.count({ where: { tenantId: farmId, userId: stranger.id } })).toBe(0);
    });

    it('accepts the organization invitation sent to that person, and nobody else\'s', async () => {
        const ctx: OrgContext = {
            requestId: TAG, userId: ownerId, organizationId, orgSlug: TAG, orgRole: 'ORG_ADMIN',
            permissions: {
                canViewPortfolio: true, canDrillDown: true, canExportReports: true,
                canManageTenants: true, canManageMembers: true, canConfigureDashboard: true,
            },
        };
        const invite = async (email: string) => tokenOf((await createOrgInviteToken(ctx, { email, role: 'ORG_READER' })).url);

        const me = await onThePhone();
        const mine = await invite(me.email);
        const preview = await previewOrgInvite(json(`/api/org/invite/${mine}`), at(mine));
        expect((await preview.json()).matchesSession).toBe(true);
        const res = await acceptOrgInvite(json(`/api/org/invite/${mine}`, {}), at(mine));
        expect(res.status).toBe(200);
        expect(await prisma.orgMembership.count({ where: { organizationId, userId: me.id } })).toBe(1);

        const theirs = await invite(`${TAG}-other-org@example.test`);
        const stranger = await onThePhone();
        const refused = await acceptOrgInvite(json(`/api/org/invite/${theirs}`, {}), at(theirs));
        expect(refused.status).toBe(403);
        expect(await prisma.orgMembership.count({ where: { organizationId, userId: stranger.id } })).toBe(0);
    });
});
