/**
 * Nobody hands out what they do not hold — on every path that hands anything
 * out.
 *
 * The caller is a RESTRICTED admin: base role ADMIN, so every coarse gate
 * opens, on a custom role that keeps member and role management and withholds
 * the evidence register. Each case is one way to end up with more than
 * that, for themselves or for somebody else, and each is paired with the same
 * call by a full ADMIN or a call that only narrows.
 *
 * Contexts come from the real resolver, because the effective permission set
 * is exactly what the bound compares.
 */
let mockPlatformSlug: string | undefined;
// API keys exist on the platform farm only (owner ruling 2026-12-22), so the
// farm under test is it.
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return {
        env: new Proxy(actual.env, {
            get: (t, k) => (k === 'PLATFORM_TENANT_SLUG' ? mockPlatformSlug : t[k as string]),
        }),
    };
});

import { randomUUID } from 'crypto';
import { MembershipStatus, Role } from '@prisma/client';

import { createApiKey } from '@/app-layer/usecases/api-keys';
import {
    assignCustomRole,
    bulkDeleteCustomRole,
    createCustomRole,
    deleteCustomRole,
    updateCustomRole,
} from '@/app-layer/usecases/custom-roles';
import { createEntraGroupMapping } from '@/app-layer/usecases/entra-group-mappings';
import { updateTenantMemberRole } from '@/app-layer/usecases/tenant-admin';
import { createInviteToken } from '@/app-layer/usecases/tenant-invites';
import type { RequestContext } from '@/app-layer/types';
import { getPermissionsForRole, type PermissionSet } from '@/lib/permissions';
import { resolveTenantContext } from '@/lib/tenant-context';
import { hashForLookup } from '@/lib/security/encryption';
import { prismaTestClient } from '../helpers/db';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const prisma = prismaTestClient();
const TAG = `grant-${randomUUID().slice(0, 8)}`;
const OVER = { code: 'GRANT_EXCEEDS_OWN_PERMISSIONS', status: 403 };

let tenantId = '';
let restrictedRoleId = '';

const RESTRICTED: PermissionSet = (() => {
    const admin = getPermissionsForRole('ADMIN');
    const evidence = Object.fromEntries(Object.keys(admin.evidence).map((k) => [k, false]));
    return { ...admin, evidence: evidence as PermissionSet['evidence'] };
})();

async function member(role: Role, customRoleId?: string) {
    const email = `${TAG}-${randomUUID().slice(0, 6)}@example.test`;
    const user = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    const membership = await prisma.tenantMembership.create({
        data: { tenantId, userId: user.id, role, status: MembershipStatus.ACTIVE, customRoleId },
    });
    return { userId: user.id, membershipId: membership.id };
}

async function ctxOf(userId: string): Promise<RequestContext> {
    const r = await resolveTenantContext({ tenantId }, userId);
    return {
        requestId: 'r', userId, tenantId, tenantSlug: r.tenant.slug,
        role: r.role, permissions: r.permissions, appPermissions: r.appPermissions,
    };
}

const customRole = (baseRole: Role, permissionsJson: unknown) =>
    prisma.tenantCustomRole.create({
        data: { tenantId, name: `${TAG}-${randomUUID().slice(0, 6)}`, baseRole, permissionsJson: permissionsJson as object },
    });

describeFn('grants stay within the grantor', () => {
    let restricted: { userId: string; membershipId: string };
    let restrictedCtx: RequestContext;
    let adminCtx: RequestContext;

    beforeAll(async () => {
        mockPlatformSlug = TAG;
        tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
        await member(Role.OWNER);
        adminCtx = await ctxOf((await member(Role.ADMIN)).userId);
        restrictedRoleId = (await customRole(Role.ADMIN, RESTRICTED)).id;
        restricted = await member(Role.ADMIN, restrictedRoleId);
        restrictedCtx = await ctxOf(restricted.userId);
        // The premise: an admin at the coarse tier who lacks evidence access.
        expect(restrictedCtx.permissions.canAdmin).toBe(true);
        expect(restrictedCtx.appPermissions.evidence.view).toBe(false);
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    describe('one\'s own custom role', () => {
        it('cannot be cleared or replaced by its holder', async () => {
            const other = await customRole(Role.ADMIN, RESTRICTED);
            for (const target of [null, other.id]) {
                await expect(assignCustomRole(restrictedCtx, restricted.membershipId, target))
                    .rejects.toMatchObject({ code: 'CUSTOM_ROLE_SELF_ASSIGN', status: 403 });
            }
        });

        it('cannot be deleted out from under itself, one at a time or in bulk', async () => {
            await expect(deleteCustomRole(restrictedCtx, restrictedRoleId)).rejects.toMatchObject(OVER);
            await expect(bulkDeleteCustomRole(restrictedCtx, { roleIds: [restrictedRoleId] }))
                .resolves.toEqual({ deleted: 0 });
            await expect(prisma.tenantMembership.findUnique({ where: { id: restricted.membershipId } }))
                .resolves.toMatchObject({ customRoleId: restrictedRoleId });
        });
    });

    it('clearing somebody else\'s is bound by what they fall back to', async () => {
        const role = await customRole(Role.ADMIN, RESTRICTED);
        const target = await member(Role.ADMIN, role.id);
        await expect(assignCustomRole(restrictedCtx, target.membershipId, null)).rejects.toMatchObject(OVER);
        await expect(assignCustomRole(adminCtx, target.membershipId, null))
            .resolves.toMatchObject({ customRoleId: null });
    });

    it('a role is measured by what it resolves to, base role included', async () => {
        // An empty blob is not an empty grant: every field falls back.
        const name = `${TAG}-base`;
        const blank = await customRole(Role.MECHANISATOR, {});
        await expect(updateCustomRole(restrictedCtx, blank.id, { baseRole: Role.ADMIN })).rejects.toMatchObject(OVER);
        await expect(createCustomRole(restrictedCtx, { name, baseRole: Role.ADMIN, permissionsJson: RESTRICTED }))
            .resolves.toMatchObject({ name });
    });

    it('a built-in role is a grant: promotion is refused, narrowing is not', async () => {
        const reader = await member(Role.READER);
        await expect(updateTenantMemberRole(restrictedCtx, { membershipId: reader.membershipId, role: Role.ADMIN }))
            .rejects.toMatchObject(OVER);
        await expect(updateTenantMemberRole(adminCtx, { membershipId: reader.membershipId, role: Role.ADMIN }))
            .resolves.toMatchObject({ role: 'ADMIN' });
        // Down again, by the caller who could not put them up.
        await expect(updateTenantMemberRole(restrictedCtx, { membershipId: reader.membershipId, role: Role.EDITOR }))
            .resolves.toMatchObject({ role: 'EDITOR' });
    });

    it('an invitation and an Entra group mapping are grants', async () => {
        const invite = (ctx: RequestContext) =>
            createInviteToken(ctx, { email: `${TAG}-i@example.test`, role: Role.ADMIN });
        await expect(invite(restrictedCtx)).rejects.toMatchObject(OVER);
        await expect(invite(adminCtx)).resolves.toMatchObject({ invite: { role: 'ADMIN' } });

        const mapping = (ctx: RequestContext) =>
            createEntraGroupMapping(ctx, { aadGroupId: randomUUID(), aadGroupName: 'g', role: 'ADMIN', priority: 1 });
        await expect(mapping(restrictedCtx)).rejects.toMatchObject(OVER);
        await expect(mapping(adminCtx)).resolves.toMatchObject({ role: 'ADMIN' });
    });

    it('an API key is a grant, and a key cannot mint one', async () => {
        const mint = (ctx: RequestContext, scopes: string[]) => createApiKey(ctx, { name: 'k', scopes });
        await expect(mint(restrictedCtx, ['*'])).rejects.toMatchObject(OVER);
        await expect(mint(restrictedCtx, ['evidence:read'])).rejects.toMatchObject(OVER);
        await expect(mint(restrictedCtx, ['tasks:write'])).resolves.toHaveProperty('plaintext');
        await expect(mint(adminCtx, ['*'])).resolves.toHaveProperty('plaintext');

        await expect(mint({ ...adminCtx, apiKeyId: 'ak', apiKeyScopes: ['*'] }, ['tasks:read']))
            .rejects.toMatchObject({ code: 'API_KEY_CANNOT_MINT', status: 403 });
    });
});
