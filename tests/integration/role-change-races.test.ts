/**
 * Integration — role changes that meet another write at the same moment
 * (#3924). Real database, real verbs.
 *
 * The overlap is FORCED: an open transaction (the gate) holds what the other
 * write would hold, the verb is started and SEEN to block, then the gate
 * commits. A verb that decided before it waited acts on what was true then.
 */
import { randomUUID } from 'crypto';

import type { PrismaClient } from '@prisma/client';

import { assignCustomRole } from '@/app-layer/usecases/custom-roles';
import { changeOrgMemberRole, removeOrgMember } from '@/app-layer/usecases/org-members';
import { provisionAllOrgAdminsToTenant } from '@/app-layer/usecases/org-provisioning';
import type { OrgContext } from '@/app-layer/types';
import { getPermissionsForRole } from '@/lib/permissions';
import { hashForLookup } from '@/lib/security/encryption';

import { blockedSessions } from '../helpers/blocked-sessions';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const T = `rcr-${randomUUID().slice(0, 8)}`;
let seq = 0;

describeFn('a role change waits for the write it would miss', () => {
    jest.setTimeout(60_000);
    let db: PrismaClient;
    beforeAll(() => { db = prismaTestClient(); });
    afterAll(async () => { await db.$disconnect(); });

    async function person() {
        const email = `${T}-p${seq++}@example.test`;
        return (await db.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    }

    /** An organisation with one farm, an ORG_ADMIN, and `member` in `role`. */
    async function organisation(role: 'ORG_ADMIN' | 'ORG_READER') {
        const slug = `${T}-${seq++}`;
        const org = await db.organization.create({ data: { name: slug, slug } });
        const [admin, member] = [await person(), await person()];
        await db.orgMembership.createMany({
            data: [
                { organizationId: org.id, userId: admin, role: 'ORG_ADMIN' },
                { organizationId: org.id, userId: member, role },
            ],
        });
        const ctx = {
            organizationId: org.id, orgSlug: slug, orgRole: 'ORG_ADMIN', userId: admin, requestId: `req-${T}`,
        } as OrgContext;
        return { orgId: org.id, ctx, admin, member };
    }

    const newFarm = () => ({ id: `t-${T}-${seq++}` });
    const farmsOf = async (userId: string) =>
        (await db.tenantMembership.findMany({ where: { userId }, select: { tenantId: true } })).map((m) => m.tenantId);

    /** Run `held` in an open transaction, start `verb`, see it wait, commit. */
    async function meet<R>(held: (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => Promise<unknown>, verb: () => Promise<R>) {
        let running!: Promise<PromiseSettledResult<R>[]>;
        await db.$transaction(async (tx) => {
            await held(tx);
            running = Promise.allSettled([verb()]);
            await blockedSessions(db, 1);
        }, { timeout: 30_000 });
        return (await running)[0]!;
    }

    it('a promotion includes a farm that was being created', async () => {
        const o = await organisation('ORG_READER');
        const { id } = newFarm();
        const r = await meet(
            (tx) => tx.tenant.create({ data: { id, name: id, slug: id, organizationId: o.orgId } }),
            () => changeOrgMemberRole(o.ctx, { userId: o.member, role: 'ORG_ADMIN' }),
        );
        expect(r.status).toBe('fulfilled');
        expect(await farmsOf(o.member)).toEqual([id]);
    });

    it.each([
        ['a demotion', (o: { ctx: OrgContext; member: string }) => changeOrgMemberRole(o.ctx, { userId: o.member, role: 'ORG_READER' })],
        ['a removal', (o: { ctx: OrgContext; member: string }) => removeOrgMember(o.ctx, { userId: o.member })],
    ])('%s takes back a membership that was being given', async (_name, verb) => {
        const o = await organisation('ORG_ADMIN');
        const { id } = newFarm();
        const r = await meet(
            async (tx) => {
                await tx.tenant.create({ data: { id, name: id, slug: id, organizationId: o.orgId } });
                await tx.tenantMembership.create({
                    data: { tenantId: id, userId: o.member, role: 'AUDITOR', provisionedByOrgId: o.orgId },
                });
            },
            (): Promise<unknown> => verb(o),
        );
        expect(r.status).toBe('fulfilled');
        expect(await farmsOf(o.member)).toEqual([]);
    });

    /** What a role change holds and writes, from another session. */
    const roleChange = (o: { orgId: string }, userId: string, role: 'ORG_ADMIN' | 'ORG_READER') =>
        async (tx: Parameters<Parameters<PrismaClient['$transaction']>[0]>[0]) => {
            await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${o.orgId} FOR UPDATE`;
            await tx.orgMembership.updateMany({ where: { organizationId: o.orgId, userId }, data: { role } });
        };

    it('a removal takes the farms back from somebody made an administrator meanwhile', async () => {
        const o = await organisation('ORG_READER');
        const { id } = newFarm();
        await db.tenant.create({ data: { id, name: id, slug: id, organizationId: o.orgId } });
        const r = await meet(
            async (tx) => {
                await roleChange(o, o.member, 'ORG_ADMIN')(tx);
                await tx.tenantMembership.create({
                    data: { tenantId: id, userId: o.member, role: 'AUDITOR', provisionedByOrgId: o.orgId },
                });
            },
            () => removeOrgMember(o.ctx, { userId: o.member }),
        );
        expect(r).toMatchObject({ status: 'fulfilled', value: { wasOrgAdmin: true } });
        expect(await farmsOf(o.member)).toEqual([]);
    });

    it('a removal is refused for somebody left the only administrator meanwhile', async () => {
        const o = await organisation('ORG_ADMIN');
        const r = await meet(roleChange(o, o.admin, 'ORG_READER'), () => removeOrgMember(o.ctx, { userId: o.member }));
        expect(r).toMatchObject({ status: 'rejected', reason: { status: 409 } });
        expect(await db.orgMembership.count({ where: { organizationId: o.orgId, role: 'ORG_ADMIN' } })).toBe(1);
    });

    it('a removal of somebody removed meanwhile says they are not a member', async () => {
        const o = await organisation('ORG_READER');
        const r = await meet(
            async (tx) => {
                await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${o.orgId} FOR UPDATE`;
                await tx.orgMembership.deleteMany({ where: { organizationId: o.orgId, userId: o.member } });
            },
            () => removeOrgMember(o.ctx, { userId: o.member }),
        );
        expect(r).toMatchObject({ status: 'rejected', reason: { status: 404 } });
    });

    it('a new farm does not place somebody whose demotion it waited for', async () => {
        const o = await organisation('ORG_ADMIN');
        const { id } = newFarm();
        await db.tenant.create({ data: { id, name: id, slug: id, organizationId: o.orgId } });
        const r = await meet(
            async (tx) => {
                await tx.$queryRaw`SELECT 1 FROM "Organization" WHERE "id" = ${o.orgId} FOR UPDATE`;
                await tx.orgMembership.updateMany({
                    where: { organizationId: o.orgId, userId: o.member }, data: { role: 'ORG_READER' },
                });
            },
            () => provisionAllOrgAdminsToTenant(o.orgId, id),
        );
        expect(r).toMatchObject({ status: 'fulfilled', value: { created: 1 } });
        expect(await farmsOf(o.admin)).toEqual([id]);
        expect(await farmsOf(o.member)).toEqual([]);
    });

    it('a custom role is refused for somebody who became the owner meanwhile', async () => {
        const { id: tenantId } = newFarm();
        await db.tenant.create({ data: { id: tenantId, name: tenantId, slug: tenantId } });
        const [owner, member] = [await person(), await person()];
        await db.tenantMembership.create({ data: { tenantId, userId: owner, role: 'OWNER' } });
        const m = await db.tenantMembership.create({ data: { tenantId, userId: member, role: 'EDITOR' } });
        const role = await db.tenantCustomRole.create({
            data: { tenantId, name: 'Полеви', baseRole: 'READER', permissionsJson: getPermissionsForRole('READER') as object },
        });
        const ctx = makeRequestContext('OWNER', {
            tenantId, userId: owner, tenantSlug: tenantId, appPermissions: getPermissionsForRole('OWNER'),
        });
        const r = await meet(
            (tx) => tx.tenantMembership.update({ where: { id: m.id }, data: { role: 'OWNER', customRoleId: null } }),
            () => assignCustomRole(ctx, m.id, role.id),
        );
        expect(r.status).toBe('rejected');
        expect(await db.tenantMembership.findUniqueOrThrow({
            where: { id: m.id }, select: { role: true, customRoleId: true },
        })).toEqual({ role: 'OWNER', customRoleId: null });
    });
});
