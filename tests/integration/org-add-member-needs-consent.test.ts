/**
 * Adding somebody to an organization by email writes an invite and nothing
 * else until they accept.
 *
 * Driven through `POST /api/org/{slug}/members` against real Postgres, because
 * the property is about ROWS: an ORG_ADMIN membership also puts the person in
 * every farm under the organization, so the write this forbids is one the
 * response body need not mention. The last case is the positive control — the
 * same person, having accepted, does end up with all three rows — without
 * which "no rows" would also be satisfied by an endpoint that does nothing.
 */
import { NextRequest } from 'next/server';
import type { PrismaClient } from '@prisma/client';

import { DB_AVAILABLE } from './db-helper';
import {
    hardDeleteOrganizations,
    hardDeleteTenants,
    prismaTestClient,
} from '../helpers/db';

const getOrgCtxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({
    __esModule: true,
    getOrgCtx: (...a: unknown[]) => getOrgCtxMock(...a),
}));
const sendInviteEmailMock = jest.fn();
jest.mock('@/lib/email/invite-email', () => ({
    __esModule: true,
    sendInviteEmail: (...a: unknown[]) => sendInviteEmailMock(...a),
}));

import { POST } from '@/app/api/org/[orgSlug]/members/route';
import { redeemOrgInvite } from '@/app-layer/usecases/org-invites';
import { hashForLookup } from '@/lib/security/encryption';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('POST /api/org/{slug}/members waits for the person', () => {
    let prisma: PrismaClient;
    const uniq = `org-consent-${Date.now()}`;
    const known = `${uniq}-known@example.com`;
    const unknown = `${uniq}-unknown@example.com`;
    let orgId = '';
    let tenantId = '';
    let adminId = '';
    let knownId = '';
    let knownInviteUrl = '';

    const add = (userEmail: string) =>
        POST(
            new NextRequest(`http://localhost/api/org/${uniq}/members`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ userEmail, role: 'ORG_ADMIN' }),
            }),
            { params: Promise.resolve({ orgSlug: uniq }) },
        );

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
        const org = await prisma.organization.create({ data: { name: uniq, slug: uniq } });
        orgId = org.id;
        const admin = await prisma.user.create({ data: { email: `${uniq}-admin@example.com` } });
        adminId = admin.id;
        await prisma.orgMembership.create({
            data: { organizationId: orgId, userId: adminId, role: 'ORG_ADMIN' },
        });
        const tenant = await prisma.tenant.create({
            data: { name: uniq, slug: uniq, organizationId: orgId },
        });
        tenantId = tenant.id;
        const person = await prisma.user.create({
            data: { email: known, emailHash: hashForLookup(known) },
        });
        knownId = person.id;
        getOrgCtxMock.mockResolvedValue({
            requestId: 'req-consent',
            userId: adminId,
            organizationId: orgId,
            orgSlug: uniq,
            orgRole: 'ORG_ADMIN',
            permissions: { canManageMembers: true },
        });
        sendInviteEmailMock.mockResolvedValue({ sent: true });
    });

    afterAll(async () => {
        await hardDeleteTenants(prisma, [tenantId]);
        await hardDeleteOrganizations(prisma, [orgId]);
        // The two people stay: the append-only trail still names them.
        await prisma.$disconnect();
    });

    it('writes no User, OrgMembership or TenantMembership, and answers alike for a known and an unknown address', async () => {
        const forKnown = await add(known);
        const forUnknown = await add(unknown);
        expect([forKnown.status, forUnknown.status]).toEqual([201, 201]);
        const a = (await forKnown.json()) as Record<string, unknown>;
        const b = (await forUnknown.json()) as Record<string, unknown>;
        // The row holds only a digest; the link is where the token is.
        knownInviteUrl = String(a.url);
        expect(Object.keys(a).sort()).toEqual(Object.keys(b).sort());
        expect(JSON.stringify(a)).not.toContain(knownId);

        expect(await prisma.orgMembership.count({ where: { organizationId: orgId } })).toBe(1);
        expect(await prisma.tenantMembership.count({ where: { tenantId } })).toBe(0);
        expect(
            await prisma.user.count({ where: { emailHash: hashForLookup(unknown) } }),
        ).toBe(0);
        expect(await prisma.orgInvite.count({ where: { organizationId: orgId } })).toBe(2);

        // The organization's own ledger must not disclose it either.
        const audit = await prisma.orgAuditLog.findMany({
            where: { organizationId: orgId, action: 'ORG_INVITE_CREATED' },
            select: { targetUserId: true },
        });
        expect(audit).toEqual([{ targetUserId: null }, { targetUserId: null }]);
    });

    it('joins the person, and records it in the farm, once they accept', async () => {
        const token = knownInviteUrl.split('/').pop()!;
        await redeemOrgInvite({ token, userId: knownId, userEmail: known });

        expect(
            await prisma.orgMembership.count({ where: { organizationId: orgId, userId: knownId } }),
        ).toBe(1);
        expect(
            await prisma.tenantMembership.count({ where: { tenantId, userId: knownId, role: 'AUDITOR' } }),
        ).toBe(1);
        expect(
            await prisma.auditLog.count({ where: { tenantId, action: 'ORG_AUDITOR_PROVISIONED' } }),
        ).toBe(1);
    });
});
