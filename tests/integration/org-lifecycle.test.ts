/**
 * Epic O-2 — full organization lifecycle integration test.
 *
 * Drives the API-layer usecases end-to-end against a real DB:
 *
 *   1. Create org (creator becomes ORG_ADMIN)
 *   2. Create 3 tenants under the org (creator becomes OWNER of each)
 *   3. Add a second user as ORG_ADMIN → AUDITOR rows fan into all 3
 *      tenants for that user
 *   4. Add a third user as ORG_READER → no fan-out
 *   5. Pre-stage a manual ADMIN row in tenant-1 for the ORG_READER
 *      to prove deprovision wouldn't touch it (practice)
 *   6. Remove the second user (ORG_ADMIN) → AUDITOR rows for THAT
 *      user are deleted in all 3 tenants; the creator's OWNER rows
 *      and the manual ADMIN row are untouched
 *   7. Last-ORG_ADMIN guard: removing the creator (only remaining
 *      ORG_ADMIN) is refused
 *
 * Calls usecases directly (not HTTP) because the DB-backed assertions
 * are the load-bearing part — HTTP routing is exercised by Playwright
 * E2E in a future O-2 follow-up.
 */
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient, hardDeleteTenants, hardDeleteOrganizations } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';

import { removeOrgMember } from '@/app-layer/usecases/org-members';
import { createOrgInviteToken, redeemOrgInvite } from '@/app-layer/usecases/org-invites';
import { createTenantUnderOrg } from '@/app-layer/usecases/org-tenants';
import { provisionOrgAdminToTenants } from '@/app-layer/usecases/org-provisioning';
import type { OrgContext } from '@/app-layer/types';
import { logger } from '@/lib/observability/logger';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('Epic O-2 — full organization lifecycle (DB-backed)', () => {
    let prisma: PrismaClient;
    const uniq = `o2-life-${Date.now()}`;
    const orgSlug = `${uniq}-org`;
    let orgId = '';
    let creatorUserId = '';
    let secondCisoUserId = '';
    let readerUserId = '';
    const createdTenantIds: string[] = [];

    function ctxFor(role: 'ORG_ADMIN' | 'ORG_READER', userId: string): OrgContext {
        return {
            requestId: `req-${role}-${userId}`,
            userId,
            organizationId: orgId,
            orgSlug,
            orgRole: role,
            permissions: {
                canViewPortfolio: true,
                canDrillDown: role === 'ORG_ADMIN',
                canExportReports: true,
                canManageTenants: role === 'ORG_ADMIN',
                canManageMembers: role === 'ORG_ADMIN',
                canConfigureDashboard: role === 'ORG_ADMIN',
            },
        };
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();

        // Create the org + creator with ORG_ADMIN. We do this directly
        // (not via the POST /api/org route) because the route depends
        // on getSessionOrThrow which is awkward to mock here; the
        // route is unit-tested separately.
        const creator = await prisma.user.create({
            data: { email: `${uniq}-creator@example.com`, name: 'Creator' },
        });
        creatorUserId = creator.id;

        const org = await prisma.organization.create({
            data: { name: `${uniq} corp`, slug: orgSlug },
        });
        orgId = org.id;

        await prisma.orgMembership.create({
            data: {
                organizationId: org.id,
                userId: creator.id,
                role: 'ORG_ADMIN',
            },
        });

        // No tenants exist yet — provisioning is a no-op for the creator.
        const initial = await provisionOrgAdminToTenants(orgId, creatorUserId);
        expect(initial.totalConsidered).toBe(0);
    });

    afterAll(async () => {
        // `hardDeleteTenants` rather than three bare `deleteMany`s, and NOT
        // behind a `.catch` — see #1432. A tenant with an active OWNER cannot
        // be hard-deleted (`tenant_membership_last_owner_guard`), so all three
        // of those calls failed, all three were swallowed, and this teardown
        // had never once worked: 18 tenants leaked across 6 runs with the
        // suite green throughout.
        await hardDeleteTenants(prisma, createdTenantIds);
        // `hardDeleteOrganizations`, not `organization.delete()`. With the
        // tenants gone the delete still failed on a foreign key — the suite
        // writes `OrgAuditLog` rows by design, and five other tables reference
        // Organization. That failure was swallowed too, which is how six
        // organizations leaked alongside the eighteen tenants. The helper
        // derives the referencing tables from the catalogue so a new FK does
        // not silently restore the leak.
        await hardDeleteOrganizations(prisma, [orgId]);
        await prisma.user.deleteMany({
            where: {
                id: { in: [creatorUserId, secondCisoUserId, readerUserId].filter(Boolean) },
            },
        }).catch(() => {});
        await prisma.$disconnect();
    });

    /** The person signs up, then accepts: the only way into an org. */
    async function inviteAndAccept(ctx: OrgContext, email: string, role: 'ORG_ADMIN' | 'ORG_READER') {
        const { url } = await createOrgInviteToken(ctx, { email, role });
        const user = await prisma.user.create({ data: { email } });
        const result = await redeemOrgInvite({ token: url.split('/').pop()!, userId: user.id, userEmail: email });
        return { result, userId: user.id };
    }

    // ── 1–2. Create 3 tenants under the org ─────────────────────────

    it('creator can create tenants under the org and becomes OWNER of each', async () => {
        const ctx = ctxFor('ORG_ADMIN', creatorUserId);

        for (const i of [1, 2, 3]) {
            const result = await createTenantUnderOrg(ctx, {
                name: `${uniq} tenant ${i}`,
                slug: `${uniq}-t${i}`,
            });
            createdTenantIds.push(result.tenant.id);

            // Tenant linked to the org.
            const tenant = await prisma.tenant.findUnique({
                where: { id: result.tenant.id },
                select: { organizationId: true, encryptedDek: true },
            });
            expect(tenant!.organizationId).toBe(orgId);
            expect(tenant!.encryptedDek).not.toBeNull();

            // OWNER membership for the creator (manually granted).
            const ownerRow = await prisma.tenantMembership.findUnique({
                where: {
                    tenantId_userId: {
                        tenantId: result.tenant.id,
                        userId: creatorUserId,
                    },
                },
            });
            expect(ownerRow!.role).toBe('OWNER');
            expect(ownerRow!.provisionedByOrgId).toBeNull();

            // No OTHER ORG_ADMINs yet, so provisionedAdmins is 0.
            expect(result.provisionedAdmins).toBe(0);
        }

        expect(createdTenantIds).toHaveLength(3);
    });

    // ── 3. Add second user as ORG_ADMIN → fan-out ───────────────────

    it('adding a second ORG_ADMIN fans AUDITOR memberships into all org tenants', async () => {
        const ctx = ctxFor('ORG_ADMIN', creatorUserId);

        const joined = await inviteAndAccept(ctx, `${uniq}-ciso2@example.com`, 'ORG_ADMIN');
        const result = joined.result;
        secondCisoUserId = joined.userId;

        expect(result.provision).toBeDefined();
        expect(result.provision!.created).toBe(3);
        expect(result.provision!.totalConsidered).toBe(3);

        // Verify each tenant has the AUDITOR row tagged with the org id.
        for (const tid of createdTenantIds) {
            const row = await prisma.tenantMembership.findUnique({
                where: {
                    tenantId_userId: { tenantId: tid, userId: secondCisoUserId },
                },
            });
            expect(row!.role).toBe('AUDITOR');
            expect(row!.provisionedByOrgId).toBe(orgId);
        }
    });

    // ── 4. Add ORG_READER → NO fan-out ──────────────────────────────

    it('adding an ORG_READER does NOT fan out tenant memberships', async () => {
        const ctx = ctxFor('ORG_ADMIN', creatorUserId);

        const joined = await inviteAndAccept(ctx, `${uniq}-reader@example.com`, 'ORG_READER');
        const result = joined.result;
        readerUserId = joined.userId;

        expect(result.provision).toBeUndefined();

        for (const tid of createdTenantIds) {
            const row = await prisma.tenantMembership.findUnique({
                where: {
                    tenantId_userId: { tenantId: tid, userId: readerUserId },
                },
            });
            expect(row).toBeNull();
        }
    });

    // ── 5. Pre-stage a manual ADMIN row for the reader ──────────────

    it('manually-granted memberships for the reader stay isolated', async () => {
        // The reader gets a MANUAL ADMIN role on tenant-1 (separate
        // from any org auto-provisioning). This is the row the
        // deprovision sweep must NEVER delete.
        await prisma.tenantMembership.create({
            data: {
                tenantId: createdTenantIds[0],
                userId: readerUserId,
                role: 'ADMIN',
                // provisionedByOrgId intentionally left NULL.
            },
        });

        const row = await prisma.tenantMembership.findUnique({
            where: {
                tenantId_userId: {
                    tenantId: createdTenantIds[0],
                    userId: readerUserId,
                },
            },
        });
        expect(row!.role).toBe('ADMIN');
        expect(row!.provisionedByOrgId).toBeNull();
    });

    // ── 6. Remove second ORG_ADMIN → fan-in (only their AUDITORs) ───

    it('removing the second ORG_ADMIN tears down AUDITOR rows ONLY for that user', async () => {
        const ctx = ctxFor('ORG_ADMIN', creatorUserId);

        const result = await removeOrgMember(ctx, { userId: secondCisoUserId });
        expect(result.wasOrgAdmin).toBe(true);
        expect(result.deprovision!.deleted).toBe(3);
        expect(result.deprovision!.tenantIds).toEqual(
            expect.arrayContaining(createdTenantIds),
        );

        // The second CISO's AUDITOR rows are gone.
        for (const tid of createdTenantIds) {
            const row = await prisma.tenantMembership.findUnique({
                where: {
                    tenantId_userId: { tenantId: tid, userId: secondCisoUserId },
                },
            });
            expect(row).toBeNull();
        }

        // Creator's OWNER rows untouched.
        for (const tid of createdTenantIds) {
            const row = await prisma.tenantMembership.findUnique({
                where: {
                    tenantId_userId: { tenantId: tid, userId: creatorUserId },
                },
            });
            expect(row!.role).toBe('OWNER');
            expect(row!.provisionedByOrgId).toBeNull();
        }

        // Reader's manual ADMIN on tenant-1 untouched.
        const readerRow = await prisma.tenantMembership.findUnique({
            where: {
                tenantId_userId: {
                    tenantId: createdTenantIds[0],
                    userId: readerUserId,
                },
            },
        });
        expect(readerRow!.role).toBe('ADMIN');
        expect(readerRow!.provisionedByOrgId).toBeNull();

        // Second CISO's OrgMembership row is also gone.
        const orgRow = await prisma.orgMembership.findUnique({
            where: {
                organizationId_userId: {
                    organizationId: orgId,
                    userId: secondCisoUserId,
                },
            },
        });
        expect(orgRow).toBeNull();
    });

    // ── 7. Last-ORG_ADMIN guard ─────────────────────────────────────

    it('refuses to remove the creator while they are the last ORG_ADMIN', async () => {
        const ctx = ctxFor('ORG_ADMIN', creatorUserId);

        await expect(
            removeOrgMember(ctx, { userId: creatorUserId }),
        ).rejects.toMatchObject({ status: 409 });

        // Creator's OrgMembership still exists.
        const stillThere = await prisma.orgMembership.findUnique({
            where: {
                organizationId_userId: {
                    organizationId: orgId,
                    userId: creatorUserId,
                },
            },
        });
        expect(stillThere).not.toBeNull();
        expect(stillThere!.role).toBe('ORG_ADMIN');

        // Their tenant OWNER memberships also still exist.
        for (const tid of createdTenantIds) {
            const row = await prisma.tenantMembership.findUnique({
                where: {
                    tenantId_userId: { tenantId: tid, userId: creatorUserId },
                },
            });
            expect(row!.role).toBe('OWNER');
        }
    });

    // ── LAST, deliberately ───────────────────────────────────────────
    //
    // This test creates a FOURTH tenant, and the assertions above range
    // over `createdTenantIds` — `toHaveLength(3)`, `provision.created ===
    // 3`, and the teardown fan-out all count it. Placed anywhere earlier,
    // it fails three tests that have nothing wrong with them.
    //
    // It cannot clean up after itself instead: `LAST_OWNER_GUARD` (a BEFORE
    // DELETE trigger, migration 20260424220000) refuses to remove a
    // tenant's last active OWNER, and the Tenant FK is not ON DELETE
    // CASCADE, so a tenant that has an OWNER cannot be hard-deleted at all
    // — tenants are SOFT-deleted. This suite's `afterAll` attempts exactly
    // that hard delete behind `.catch(() => {})` and has therefore never
    // worked: 18 leaked tenants over 6 runs when measured (#1432).
    it('creating a tenant declares its RLS bypass instead of tripping the warning (#1368)', async () => {
        /**
         * The property is the ABSENCE of a log line, which is why this lives
         * in the integration suite rather than the unit one.
         *
         * `tests/unit/usecases/org-tenants.test.ts` mocks both `@/lib/prisma`
         * and the logger, so the RLS middleware is never in the path and the
         * warning can neither fire nor be observed — a mocked test cannot see
         * a defect in the thing it replaced, which is the lesson
         * `rls-middleware`'s own docblock records about this exact module.
         *
         * Before the fix: three `rls-middleware.missing_tenant_context` WARNs
         * per create, because the middleware escalates a write with no tenant
         * context and no DECLARED bypass. The writes were always correct —
         * there is no tenant to scope to while creating one — so the warning
         * fired on a healthy path, three times for every tenant created under
         * an org.
         *
         * After: one `rls-middleware.bypass_invoked` at INFO naming
         * `org-tenant-bootstrap`, and no warning.
         */
        const ctx = ctxFor('ORG_ADMIN', creatorUserId);
        type Line = { msg: string; meta: Record<string, unknown> };
        const warns: Line[] = [];
        const infos: Line[] = [];
        // `jest.spyOn` rather than assignment: the logger's methods are
        // readonly, and a spy restores itself even if the create throws.
        const tap = (into: Line[]) =>
            ((msg: string, meta?: unknown) => {
                into.push({ msg: String(msg), meta: (meta ?? {}) as Record<string, unknown> });
            }) as never;
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(tap(warns));
        const infoSpy = jest.spyOn(logger, 'info').mockImplementation(tap(infos));

        try {
            const result = await createTenantUnderOrg(ctx, {
                name: `${uniq} bypass-probe`,
                slug: `${uniq}-bypass`,
            });
            createdTenantIds.push(result.tenant.id);

            // The control FIRST: if the bypass were not invoked at all, the
            // absence of warnings below would prove nothing — it would be
            // satisfied by a create that never reached the middleware, or by
            // a logger tap that captured nothing.
            const bypasses = infos.filter((l) => l.msg === 'rls-middleware.bypass_invoked');
            expect(bypasses.length).toBeGreaterThan(0);

            // Pinned to the REASON, not just to "a bypass happened". Without
            // this the test would still pass if the declaration were changed
            // to any other reason in the allowlist, which is the one thing a
            // reviewer auditing bypasses reads.
            expect(bypasses.map((l) => l.meta.reason)).toContain('org-tenant-bootstrap');

            // And the property: no missing-context warning on a healthy path.
            expect(
                warns
                    .filter((l) => l.msg === 'rls-middleware.missing_tenant_context')
                    .map((l) => `${l.meta.model}.${l.meta.action}`),
            ).toEqual([]);
        } finally {
            warnSpy.mockRestore();
            infoSpy.mockRestore();
        }
    });
});
