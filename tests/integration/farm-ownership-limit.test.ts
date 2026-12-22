/**
 * How many farms one person may own is bounded, on every door a person has.
 *
 * Runs against a real database because the property is about CONCURRENT
 * creations: a count read outside the lock passes every sequential test here.
 */
jest.mock('@/env', () => {
    const actual = jest.requireActual<typeof import('@/env')>('@/env');
    // A Proxy, not a spread: the validated `env` has no own keys to copy.
    return {
        __esModule: true,
        ...actual,
        env: new Proxy(actual.env, {
            get: (target, key) =>
                key === 'MAX_FARMS_PER_PERSON' ? 3 : Reflect.get(target, key),
        }),
    };
});

import { randomUUID } from 'crypto';

import { maxFarmsPerPerson } from '@/app-layer/usecases/farm-limit';
import { createFarmForUser } from '@/app-layer/usecases/farm-creation';
import { createTenantUnderOrg } from '@/app-layer/usecases/org-tenants';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';
import type { OrgContext } from '@/app-layer/types';
import { getOrgPermissions } from '@/lib/permissions';
import { hashForLookup } from '@/lib/security/encryption';
import { DB_AVAILABLE } from './db-helper';
import { hardDeleteOrganizations, hardDeleteTenants, prismaTestClient } from '../helpers/db';

const prisma = prismaTestClient();
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const MAX = 3;
const people: string[] = [];
const orgs: string[] = [];

async function makePerson(): Promise<{ id: string; email: string }> {
    const email = `farm-limit-${randomUUID()}@example.test`;
    const user = await prisma.user.create({
        data: { email, emailHash: hashForLookup(email) },
        select: { id: true },
    });
    people.push(user.id);
    return { id: user.id, email };
}

const createOwn = (p: { id: string; email: string }) =>
    createFarmForUser(
        { requestId: `req-${randomUUID()}`, userId: p.id, userEmail: p.email },
        { name: 'Test Farm' },
    );

async function orgCtxFor(userId: string): Promise<OrgContext> {
    const org = await prisma.organization.create({
        data: { name: 'Limit Org', slug: `limit-org-${randomUUID().slice(0, 8)}` },
    });
    orgs.push(org.id);
    await prisma.orgMembership.create({
        data: { organizationId: org.id, userId, role: 'ORG_ADMIN' },
    });
    return {
        requestId: `req-${randomUUID()}`,
        userId,
        organizationId: org.id,
        orgSlug: org.slug,
        orgRole: 'ORG_ADMIN',
        permissions: getOrgPermissions('ORG_ADMIN'),
    };
}

const createInOrg = (ctx: OrgContext) =>
    createTenantUnderOrg(ctx, { name: 'Org Farm', slug: `limit-${randomUUID().slice(0, 12)}` });

const ownedBy = (userId: string) =>
    prisma.tenantMembership.count({
        where: { userId, role: 'OWNER', status: 'ACTIVE', tenant: { deletedAt: null } },
    });

const REFUSED = { code: 'FARM_LIMIT_REACHED', status: 403, params: { max: MAX } };

describeFn('farms one person may own', () => {
    afterAll(async () => {
        const owned = await prisma.tenantMembership.findMany({
            where: { userId: { in: people } },
            select: { tenantId: true },
        });
        await hardDeleteTenants(prisma, owned.map((m: { tenantId: string }) => m.tenantId));
        await hardDeleteOrganizations(prisma, orgs);
        await prisma.$disconnect();
    });

    it('creations started together never pass the ceiling, through either door', async () => {
        expect(maxFarmsPerPerson()).toBe(MAX);
        const person = await makePerson();
        const org = await orgCtxFor(person.id);
        const results = await Promise.allSettled([
            createOwn(person), createInOrg(org), createOwn(person),
            createInOrg(org), createOwn(person), createInOrg(org),
        ]);
        // The control: exactly MAX went through, so this is not a refusal of
        // everything.
        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(MAX);
        for (const r of results) {
            if (r.status === 'rejected') expect(r.reason).toMatchObject(REFUSED);
        }
        expect(await ownedBy(person.id)).toBe(MAX);
    });

    it('each door refuses on its own, and a farm no longer live frees a place', async () => {
        const person = await makePerson();
        const org = await orgCtxFor(person.id);
        const farms = [];
        for (let i = 0; i < MAX; i += 1) farms.push((await createOwn(person)).farm);

        await expect(createOwn(person)).rejects.toMatchObject(REFUSED);
        await expect(createInOrg(org)).rejects.toMatchObject(REFUSED);

        await prisma.tenant.update({
            where: { id: farms[0].id },
            data: { deletedAt: new Date() },
        });
        await createInOrg(org);
        expect(await ownedBy(person.id)).toBe(MAX);
    });

    it('is per person, and does not bind the platform console', async () => {
        const full = await makePerson();
        for (let i = 0; i < MAX; i += 1) await createOwn(full);

        await createOwn(await makePerson());
        await createTenantWithOwner({
            name: 'Operator Farm',
            slug: `limit-op-${randomUUID().slice(0, 12)}`,
            ownerEmail: full.email,
            requestId: `req-${randomUUID()}`,
        });
        expect(await ownedBy(full.id)).toBe(MAX + 1);
    });
});
