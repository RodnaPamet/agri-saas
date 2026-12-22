/**
 * Epic O-3 — portfolio drill-down DB-backed lifecycle.
 *
 * Proves the load-bearing security property end-to-end against real
 * Postgres + RLS:
 *
 *   1. CREATE org with 2 child tenants
 *   2. CREATE the CISO + their auto-provisioned AUDITOR membership in
 *      both tenants (mirrors what `provisionOrgAdminToTenants` does
 *      at runtime)
 *   3. SEED tenant-scoped Evidence rows in each tenant — including
 *      some that should be excluded by the drill-down filter
 *      (APPROVED evidence, future review date)
 *   4. CALL the drill-down usecases via the OrgContext — both the
 *      bounded dashboard preview (`getOverdueEvidenceAcrossOrg`) and
 *      the cursor-paginated drill-down page
 *      (`listOverdueEvidenceAcrossOrg`)
 *   5. ASSERT the returned rows are merged across both tenants,
 *      tenant-attributed, exclude the rows that should be filtered
 *      out, and — for the paginated variant — that the cursor hands
 *      off cleanly across the tenant fan-out (no gaps, no repeats)
 *
 * The GRC teardown removed the practices drill-down; evidence is the
 * surviving cross-tenant drill-down surface and carries the same
 * property.
 *
 * Each per-tenant query inside the usecase runs through
 * `withTenantDb(tid, ...)` — `SET LOCAL ROLE app_user` + `SELECT
 * set_config('app.tenant_id', $1)`. RLS checks the tenant, not the
 * person: who may drill down is `canDrillDown`, checked in the usecase
 * and asserted below. If a future regression
 * introduced a runInGlobalContext bypass somewhere in the drill-down
 * chain, this test would still pass — the load-bearing structural
 * test is `tests/unit/no-direct-prisma.test.ts`'s
 * WITH_TENANT_DB_ALLOWLIST. This integration test complements it by
 * proving the orchestration works against the real schema.
 *
 * Gated by DB_AVAILABLE — skips locally without Postgres + migrations
 * applied; runs in CI.
 */
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';

import {
    getOverdueEvidenceAcrossOrg,
    getPortfolioSummary,
    getPortfolioTenantHealth,
    listOverdueEvidenceAcrossOrg,
} from '@/app-layer/usecases/portfolio';
import type { OrgContext } from '@/app-layer/types';
import { generateAndWrapDek } from '@/lib/security/tenant-keys';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

describeFn('Epic O-3 — portfolio drill-down lifecycle (DB-backed)', () => {
    let prisma: PrismaClient;
    const uniq = `o3-life-${Date.now()}`;
    const orgSlug = `${uniq}-org`;
    let orgId = '';
    let cisoUserId = '';
    const tenantSlugs = [`${uniq}-t1`, `${uniq}-t2`];
    const tenantIds: string[] = [];
    const tenantNames: string[] = [];

    function ctxFor(): OrgContext {
        return {
            requestId: 'req-test',
            userId: cisoUserId,
            organizationId: orgId,
            orgSlug,
            orgRole: 'ORG_ADMIN',
            permissions: {
                canViewPortfolio: true,
                canDrillDown: true,
                canExportReports: true,
                canManageTenants: true,
                canManageMembers: true,
            canConfigureDashboard: true,
            },
        };
    }

    beforeAll(async () => {
        prisma = prismaTestClient();
        await prisma.$connect();

        // ── Org + CISO + 2 tenants ────────────────────────────────
        const org = await prisma.organization.create({
            data: { name: `${uniq} corp`, slug: orgSlug },
        });
        orgId = org.id;

        const ciso = await prisma.user.create({
            data: { email: `${uniq}-ciso@example.com`, name: 'CISO Test' },
        });
        cisoUserId = ciso.id;

        await prisma.orgMembership.create({
            data: { organizationId: org.id, userId: ciso.id, role: 'ORG_ADMIN' },
        });

        for (let i = 0; i < tenantSlugs.length; i++) {
            const slug = tenantSlugs[i];
            const name = `${uniq} tenant ${i + 1}`;
            const { wrapped } = generateAndWrapDek();
            const tenant = await prisma.tenant.create({
                data: {
                    name,
                    slug,
                    organizationId: org.id,
                    encryptedDek: wrapped,
                },
            });
            tenantIds.push(tenant.id);
            tenantNames.push(name);

            // The CISO's auto-provisioned AUDITOR membership in this
            // tenant — what makes the per-tenant withTenantDb read
            // succeed under RLS.
            await prisma.tenantMembership.create({
                data: {
                    tenantId: tenant.id,
                    userId: ciso.id,
                    role: 'AUDITOR',
                    provisionedByOrgId: org.id,
                },
            });

            // ── Evidence ──
            // One overdue + one excluded (APPROVED, regardless of date) + one excluded (future review).
            const tenDaysAgo = new Date(Date.now() - 10 * 86400_000);
            const fiveDaysFromNow = new Date(Date.now() + 5 * 86400_000);
            await prisma.evidence.create({
                data: {
                    tenantId: tenant.id,
                    title: `t${i + 1} overdue evidence`,
                    type: 'TEXT',
                    nextReviewDate: tenDaysAgo,
                    status: 'SUBMITTED',
                },
            });
            await prisma.evidence.create({
                data: {
                    tenantId: tenant.id,
                    title: `t${i + 1} approved evidence`,
                    type: 'TEXT',
                    nextReviewDate: tenDaysAgo,
                    status: 'APPROVED', // excluded
                },
            });
            await prisma.evidence.create({
                data: {
                    tenantId: tenant.id,
                    title: `t${i + 1} future review evidence`,
                    type: 'TEXT',
                    nextReviewDate: fiveDaysFromNow, // excluded
                    status: 'SUBMITTED',
                },
            });
        }
    });

    afterAll(async () => {
        await prisma.evidence.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => {});
        await prisma.tenantMembership.deleteMany({ where: { tenantId: { in: tenantIds } } }).catch(() => {});
        await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } }).catch(() => {});
        await prisma.orgMembership.deleteMany({ where: { organizationId: orgId } }).catch(() => {});
        await prisma.organization.delete({ where: { id: orgId } }).catch(() => {});
        await prisma.user.delete({ where: { id: cisoUserId } }).catch(() => {});
        await prisma.$disconnect();
    });

    // ── Drill-down: evidence (bounded preview) ────────────────────

    it('getOverdueEvidenceAcrossOrg returns rows with nextReviewDate<now AND status≠APPROVED', async () => {
        const rows = await getOverdueEvidenceAcrossOrg(ctxFor());

        // 2 tenants × 1 SUBMITTED-overdue = 2 rows. APPROVED and
        // future-review rows must be excluded.
        expect(rows).toHaveLength(2);

        // Both tenants represented, attribution intact.
        const slugs = rows.map((r) => r.tenantSlug).sort();
        expect(slugs).toEqual(tenantSlugs.slice().sort());

        for (const r of rows) {
            expect(r.status).not.toBe('APPROVED');
            expect(r.daysOverdue).toBeGreaterThanOrEqual(9);
            expect(r.title).toMatch(/overdue evidence$/);
            expect(r.drillDownUrl).toBe(`/t/${r.tenantSlug}/evidence/${r.evidenceId}`);
        }
    });

    // ── Drill-down: evidence (cursor-paginated) ───────────────────
    //
    // Same withTenantDb fan-out as the preview above, but walked one
    // row at a time so the cursor hand-off is exercised across the
    // tenant boundary: page 1 is served from one tenant's slice and
    // page 2 from the other's, and the encoded cursor is what stops
    // the second call re-emitting the first row.

    it('listOverdueEvidenceAcrossOrg pages across both tenants with no gaps or repeats', async () => {
        const preview = await getOverdueEvidenceAcrossOrg(ctxFor());
        const expectedIds = preview.map((r) => r.evidenceId).sort();
        expect(expectedIds).toHaveLength(2);

        const page1 = await listOverdueEvidenceAcrossOrg(ctxFor(), { limit: 1 });
        expect(page1.rows).toHaveLength(1);
        expect(page1.nextCursor).not.toBeNull();

        const page2 = await listOverdueEvidenceAcrossOrg(ctxFor(), {
            limit: 1,
            cursor: page1.nextCursor as string,
        });
        expect(page2.rows).toHaveLength(1);
        // Only 2 overdue rows exist org-wide, so page 2 is the last.
        expect(page2.nextCursor).toBeNull();

        // No repeats, no gaps: the two pages reconstruct exactly the
        // preview's row set, and each page came from a different tenant.
        const pagedIds = [page1.rows[0].evidenceId, page2.rows[0].evidenceId].sort();
        expect(pagedIds).toEqual(expectedIds);
        expect(page1.rows[0].tenantSlug).not.toBe(page2.rows[0].tenantSlug);

        for (const r of [...page1.rows, ...page2.rows]) {
            expect(r.status).not.toBe('APPROVED');
            expect(r.title).toMatch(/overdue evidence$/);
            expect(r.drillDownUrl).toBe(`/t/${r.tenantSlug}/evidence/${r.evidenceId}`);
        }
    });

    it('refuses both reads to a member who may not drill down', async () => {
        // The admin's calls above are the control: the same rows are there.
        const admin = ctxFor();
        const reader: OrgContext = {
            ...admin,
            orgRole: 'ORG_READER',
            permissions: { ...admin.permissions, canDrillDown: false },
        };
        await expect(getOverdueEvidenceAcrossOrg(reader)).rejects.toMatchObject({ status: 403 });
        await expect(listOverdueEvidenceAcrossOrg(reader)).rejects.toMatchObject({ status: 403 });
        await expect(getPortfolioSummary(reader)).resolves.toMatchObject({ organizationId: orgId });
    });

    // ── Aggregation: portfolio summary + tenant health ────────────

    it('getPortfolioSummary aggregates only org-linked tenants', async () => {
        const summary = await getPortfolioSummary(ctxFor());

        expect(summary.organizationId).toBe(orgId);
        expect(summary.tenants.total).toBe(tenantIds.length);
        // Snapshots haven't been seeded, so all tenants are pending.
        expect(summary.tenants.pending).toBe(tenantIds.length);
        expect(summary.rag.pending).toBe(tenantIds.length);
    });

    it('getPortfolioTenantHealth emits one row per linked tenant with correct slug + name', async () => {
        const rows = await getPortfolioTenantHealth(ctxFor());

        expect(rows).toHaveLength(tenantIds.length);
        const slugs = rows.map((r) => r.slug).sort();
        expect(slugs).toEqual(tenantSlugs.slice().sort());
        // No snapshots yet → metric fields null, hasSnapshot=false.
        // (coveragePercent left the DTO with the practice models; the
        // surviving metric field is overdueEvidence.)
        for (const r of rows) {
            expect(r.hasSnapshot).toBe(false);
            expect(r.snapshotDate).toBeNull();
            expect(r.overdueEvidence).toBeNull();
            expect(r.rag).toBeNull();
            expect(r.drillDownUrl).toBe(`/t/${r.slug}/dashboard`);
        }
    });
});
