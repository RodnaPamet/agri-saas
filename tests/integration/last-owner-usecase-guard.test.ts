/**
 * Integration tests for usecase-layer last-OWNER guard (Epic 1, PR 4).
 *
 * Verifies the user-friendly checks in `updateTenantMemberRole` and
 * `deactivateTenantMember` that sit in front of the DB trigger backstop.
 *
 * Covers:
 *   - Demoting the only OWNER → friendly forbidden
 *   - Deactivating the only OWNER → friendly forbidden
 *   - Non-OWNER promoting to OWNER → friendly forbidden
 *   - Non-OWNER demoting an OWNER → friendly forbidden
 *   - Second OWNER present → demotion allowed (happy path)
 *   - Promoting to OWNER clears a custom role; any other change keeps it
 */

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { makeRequestContext } from '../helpers/make-context';
import { getPermissionsForRole } from '@/lib/permissions';
import { resolveTenantContext } from '@/lib/tenant-context';
import type { PrismaClient } from '@prisma/client';

import {
    updateTenantMemberRole,
    deactivateTenantMember,
    removeTenantMember,
    reactivateTenantMember,
    bulkDeactivateTenantMember,
    bulkRemoveTenantMember,
} from '@/app-layer/usecases/tenant-admin';
import { createTenantWithOwner } from '@/app-layer/usecases/tenant-lifecycle';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('usecase-layer last-OWNER guard', () => {
    let prisma: PrismaClient;

    const tenantSlugs: string[] = [];
    const userEmails: string[] = [];

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();
    });

    afterAll(async () => {
        try {
            const tenants = await prisma.tenant.findMany({
                where: { slug: { in: tenantSlugs } },
                select: { id: true },
            });
            const ids = tenants.map((t) => t.id);
            if (ids.length > 0) {
                await prisma.auditLog.deleteMany({ where: { tenantId: { in: ids } } });
                await prisma.tenantInvite.deleteMany({ where: { tenantId: { in: ids } } });
                await prisma.tenantMembership.deleteMany({ where: { tenantId: { in: ids } } });
                await prisma.tenantOnboarding.deleteMany({ where: { tenantId: { in: ids } } });
            }
        } catch { /* best effort */ }
        try {
            await prisma.tenant.deleteMany({ where: { slug: { in: tenantSlugs } } });
        } catch { /* best effort */ }
        try {
            await prisma.user.deleteMany({ where: { email: { in: userEmails } } });
        } catch { /* best effort */ }
        await prisma.$disconnect();
    });

    function slugFor(suffix: string): string {
        const slug = `uc-owner-guard-${suffix}-${Date.now()}`;
        tenantSlugs.push(slug);
        return slug;
    }

    function emailFor(suffix: string): string {
        const email = `uc-owner-guard-${suffix}-${Date.now()}@example.com`;
        userEmails.push(email);
        return email;
    }

    async function setupTenantWithOwner(suffix: string) {
        const slug = slugFor(suffix);
        const ownerEmail = emailFor(`owner-${suffix}`);
        const result = await createTenantWithOwner({
            name: `UC Owner Guard ${suffix}`,
            slug,
            ownerEmail,
            requestId: `req-${suffix}`,
        });

        const ownerMembership = await prisma.tenantMembership.findFirst({
            where: { tenantId: result.tenant.id, role: 'OWNER', status: 'ACTIVE' },
            select: { id: true },
        });

        const ownerCtx = makeRequestContext('OWNER', {
            userId: result.ownerUserId,
            tenantId: result.tenant.id,
            tenantSlug: slug,
            appPermissions: getPermissionsForRole('OWNER'),
        });

        return {
            tenantId: result.tenant.id,
            slug,
            ownerEmail,
            ownerUserId: result.ownerUserId,
            ownerMembershipId: ownerMembership!.id,
            ownerCtx,
        };
    }

    async function addMember(tenantId: string, slug: string, suffix: string, role: 'ADMIN' | 'EDITOR') {
        const email = emailFor(suffix);
        const user = await prisma.user.create({
            data: { email, name: email.split('@')[0] },
            select: { id: true },
        });
        userEmails.push(email); // already tracked via emailFor
        const membership = await prisma.tenantMembership.create({
            data: { tenantId, userId: user.id, role, status: 'ACTIVE' },
            select: { id: true },
        });
        const ctx = makeRequestContext(role, {
            userId: user.id,
            tenantId,
            tenantSlug: slug,
            appPermissions: getPermissionsForRole(role),
        });
        return { userId: user.id, membershipId: membership.id, ctx };
    }

    /** Wait until a session of this database is blocked on a lock. */
    async function blockedSession(): Promise<void> {
        for (let i = 0; i < 80; i += 1) {
            const [row] = await prisma.$queryRaw<{ n: number }[]>`
                SELECT count(*)::int AS n FROM pg_stat_activity
                WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
            if (row!.n > 0) return;
            await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error('the promotion never blocked: the two writes did not overlap');
    }

    // ── 1. Demoting the only OWNER ──────────────────────────────────────

    it('1. updateTenantMemberRole: demoting the only OWNER throws forbidden', async () => {
        const { ownerCtx, ownerMembershipId } = await setupTenantWithOwner('demote-last');

        await expect(
            updateTenantMemberRole(ownerCtx, {
                membershipId: ownerMembershipId,
                role: 'ADMIN',
            }),
        ).rejects.toThrow(/last OWNER/);
    });

    // ── 2. Deactivating the only OWNER ────────────────────────────────

    it('2. deactivateTenantMember: deactivating the only OWNER throws forbidden', async () => {
        const { tenantId, slug, ownerMembershipId } =
            await setupTenantWithOwner('deactivate-last');

        // Somebody else acting (self-deactivation would fire for ownerCtx),
        // holding owner-management, because an ADMIN is refused an OWNER's
        // row before the count is ever read (case 6). The assertion target is
        // the last-OWNER count guard.
        const admin = await addMember(tenantId, slug, 'admin-for-deactivate', 'ADMIN');
        const acting = { ...admin.ctx, appPermissions: getPermissionsForRole('OWNER') };

        await expect(
            deactivateTenantMember(acting, {
                membershipId: ownerMembershipId,
            }),
        ).rejects.toThrow(/last OWNER/);
    });

    // ── 3. Non-OWNER trying to promote to OWNER ────────────────────────

    it('3. updateTenantMemberRole: ADMIN cannot promote a member to OWNER', async () => {
        const { tenantId, slug } = await setupTenantWithOwner('non-owner-promote');
        const admin = await addMember(tenantId, slug, 'admin-promote', 'ADMIN');
        const editor = await addMember(tenantId, slug, 'editor-promote', 'EDITOR');

        await expect(
            updateTenantMemberRole(admin.ctx, {
                membershipId: editor.membershipId,
                role: 'OWNER',
            }),
        ).rejects.toThrow(/Only OWNERs can promote/);
    });

    // ── 4. Non-OWNER trying to modify an OWNER's membership ───────────

    it('4. updateTenantMemberRole: ADMIN cannot demote an OWNER', async () => {
        const { tenantId, slug, ownerMembershipId } = await setupTenantWithOwner('non-owner-demote');
        const admin = await addMember(tenantId, slug, 'admin-demote', 'ADMIN');

        await expect(
            updateTenantMemberRole(admin.ctx, {
                membershipId: ownerMembershipId,
                role: 'ADMIN',
            }),
        ).rejects.toThrow(/Only OWNERs can modify/);
    });

    // ── 5. Happy path: second OWNER present → demotion allowed ─────────

    it('5. updateTenantMemberRole: can demote OWNER when a second OWNER exists', async () => {
        const { tenantId, ownerCtx, ownerMembershipId } =
            await setupTenantWithOwner('two-owners');

        // Add second OWNER directly (bypass usecase to avoid circular permission check).
        const email2 = emailFor('owner2-two');
        const user2 = await prisma.user.create({
            data: { email: email2, name: 'Owner Two' },
            select: { id: true },
        });
        await prisma.tenantMembership.create({
            data: { tenantId, userId: user2.id, role: 'OWNER', status: 'ACTIVE' },
        });

        // Demoting the first OWNER should now succeed.
        const updated = await updateTenantMemberRole(ownerCtx, {
            membershipId: ownerMembershipId,
            role: 'ADMIN',
        });

        expect(updated.role).toBe('ADMIN');
    });

    // ── A custom role and OWNER do not go together (#3795) ─────────────

    it('updateTenantMemberRole: promoting to OWNER clears a custom role, another role keeps it', async () => {
        const { tenantId, slug, ownerCtx } = await setupTenantWithOwner('custom-role');
        const member = await addMember(tenantId, slug, 'custom-role-member', 'EDITOR');
        const role = await prisma.tenantCustomRole.create({
            data: { tenantId, name: 'Агроном', baseRole: 'EDITOR', permissionsJson: {} },
        });
        await prisma.tenantMembership.update({
            where: { id: member.membershipId }, data: { customRoleId: role.id },
        });

        // Not a promotion to OWNER: the farm's limit on this person stays.
        const asAdmin = await updateTenantMemberRole(ownerCtx, { membershipId: member.membershipId, role: 'ADMIN' });
        expect(asAdmin.customRoleId).toBe(role.id);

        await updateTenantMemberRole(ownerCtx, { membershipId: member.membershipId, role: 'OWNER' });

        // Through the resolver every request uses, not the column.
        const resolved = await resolveTenantContext({ tenantSlug: slug }, member.userId);
        expect(resolved.role).toBe('OWNER');
        expect(resolved.appPermissions.admin.owner_management).toBe(true);

        const entries = await prisma.auditLog.findMany({
            where: { tenantId, action: 'MEMBER_ROLE_CHANGED' },
            select: { detailsJson: true },
        });
        const cleared = entries
            .map((e) => e.detailsJson as Record<string, unknown>)
            .filter((d) => 'clearedCustomRoleId' in d);
        expect(cleared).toEqual([expect.objectContaining({ toStatus: 'OWNER', clearedCustomRoleId: role.id })]);
    });

    it('updateTenantMemberRole: a custom role assigned while the promotion waits is cleared too', async () => {
        const { tenantId, slug, ownerCtx } = await setupTenantWithOwner('custom-role-race');
        const member = await addMember(tenantId, slug, 'custom-role-race-member', 'EDITOR');
        const role = await prisma.tenantCustomRole.create({
            data: { tenantId, name: 'Агроном', baseRole: 'EDITOR', permissionsJson: {} },
        });

        // The promotion has read a member with no custom role when it blocks.
        let promotion!: ReturnType<typeof updateTenantMemberRole>;
        await prisma.$transaction(async (tx) => {
            await tx.tenantMembership.update({
                where: { id: member.membershipId }, data: { customRoleId: role.id },
            });
            promotion = updateTenantMemberRole(ownerCtx, { membershipId: member.membershipId, role: 'OWNER' });
            promotion.catch(() => undefined);
            await blockedSession();
        }, { timeout: 15_000 });
        await promotion;

        const resolved = await resolveTenantContext({ tenantSlug: slug }, member.userId);
        expect(resolved.role).toBe('OWNER');
        expect(resolved.appPermissions.admin.owner_management).toBe(true);
    });

    // ── 6. An OWNER's row is an OWNER's to touch, by EVERY verb ────────
    //
    // Two owners throughout, so the last-OWNER protection cannot be what
    // refuses: the only thing left to say no is who is asking.

    async function twoOwnersAndAnAdmin(suffix: string) {
        const setup = await setupTenantWithOwner(suffix);
        const user = await prisma.user.create({
            data: { email: emailFor(`second-${suffix}`), name: 'Owner Two' },
            select: { id: true },
        });
        const second = await prisma.tenantMembership.create({
            data: { tenantId: setup.tenantId, userId: user.id, role: 'OWNER', status: 'ACTIVE' },
            select: { id: true },
        });
        const admin = await addMember(setup.tenantId, setup.slug, `admin-${suffix}`, 'ADMIN');
        const statusOf = async () =>
            (await prisma.tenantMembership.findUniqueOrThrow({ where: { id: second.id } })).status;
        return { ...setup, secondId: second.id, admin, statusOf };
    }

    it('6. deactivate / remove / reactivate: refused to an ADMIN, open to an OWNER', async () => {
        const { ownerCtx, secondId, admin, statusOf } = await twoOwnersAndAnAdmin('verbs');
        const refused = { code: 'OWNER_MANAGEMENT_REQUIRED' };
        const input = { membershipId: secondId };

        await expect(deactivateTenantMember(admin.ctx, input)).rejects.toMatchObject(refused);
        await expect(removeTenantMember(admin.ctx, input)).rejects.toMatchObject(refused);
        expect(await statusOf()).toBe('ACTIVE');

        await deactivateTenantMember(ownerCtx, input);
        expect(await statusOf()).toBe('DEACTIVATED');
        await expect(reactivateTenantMember(admin.ctx, input)).rejects.toMatchObject(refused);
        // Inactive is not a loophole: the row is still an owner's.
        await expect(removeTenantMember(admin.ctx, input)).rejects.toMatchObject(refused);
        expect(await statusOf()).toBe('DEACTIVATED');

        await reactivateTenantMember(ownerCtx, input);
        await removeTenantMember(ownerCtx, input);
        expect(await statusOf()).toBe('REMOVED');
    });

    it('7. bulk forms skip an OWNER row for an ADMIN and still do the rest', async () => {
        const { tenantId, slug, ownerCtx, secondId, admin, statusOf } = await twoOwnersAndAnAdmin('bulk');
        const editor = await addMember(tenantId, slug, 'editor-bulk', 'EDITOR');
        const membershipIds = [secondId, editor.membershipId];

        expect(await bulkDeactivateTenantMember(admin.ctx, { membershipIds })).toEqual({ deactivated: 1, skipped: 1 });
        expect(await bulkRemoveTenantMember(admin.ctx, { membershipIds })).toEqual({ removed: 1, skipped: 1 });
        expect(await statusOf()).toBe('ACTIVE');

        expect(await bulkRemoveTenantMember(ownerCtx, { membershipIds: [secondId] })).toEqual({ removed: 1, skipped: 0 });
        expect(await statusOf()).toBe('REMOVED');
    });
});
