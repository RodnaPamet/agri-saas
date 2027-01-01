/**
 * Epic O-3 — portfolio CSV export.
 *
 *   GET /api/org/[orgSlug]/portfolio/export
 *
 * Returns a single multi-section CSV containing the org's portfolio
 * summary, the tenant-health table, and ONE drill-down list (overdue
 * evidence). Sections are separated by blank rows + section-header rows
 * so spreadsheet apps render them cleanly.
 *
 * This said "the three drill-down lists (non-performing practices,
 * critical risks, overdue evidence)" until #3080, while the body below
 * already carried the correction inline — the risk register was uprooted
 * and Practice went in the GRC teardown. A header naming sections the CSV
 * does not contain is read by whoever automates against the export.
 *
 * Permission model:
 *   - `canExportReports` — required (ORG_ADMIN + ORG_READER both
 *     have it; this gate is for any future role that doesn't).
 *   - The drill-down sections of the export require `canDrillDown`
 *     additionally; if missing, those sections are omitted (the
 *     summary remains, since ORG_READERs can still see and export
 *     it). Documented in the file header so contributors don't
 *     "fix" the export to fail-fast — partial export by role is the
 *     intent.
 *
 * PDF is intentionally not implemented in v1 — the architecture doc
 * names CSV/PDF as alternatives. CSV satisfies the operator use case
 * (paste into spreadsheet, archive in evidence vault). A PDF surface
 * can be added later by composing the same usecases through pdfkit
 * (see `src/app/api/t/[tenantSlug]/audits/.../pack` for the existing
 * pdfkit pattern).
 */
import type { NextRequest } from 'next/server';

import { getOrgCtx } from '@/app-layer/context';
import { withApiErrorHandling } from '@/lib/errors/api';
import { forbidden } from '@/lib/errors/types';
import {
    getPortfolioSummary,
    getPortfolioTenantHealth,
    getOverdueEvidenceAcrossOrg,
} from '@/app-layer/usecases/portfolio';
import { csvResponse } from '@/lib/http/csv-response';
import { resolveRequestLocale } from '@/lib/i18n/request-locale';
import { csvDay, type CsvCell } from '@/lib/reports/csv';

interface RouteContext {
    params: Promise<{ orgSlug: string }>;
}

// ── Route ──────────────────────────────────────────────────────────────

export const GET = withApiErrorHandling(
    async (req: NextRequest, routeCtx: RouteContext) => {
        const ctx = await getOrgCtx((await routeCtx.params), req);
        if (!ctx.permissions.canExportReports) {
            throw forbidden('You do not have permission to export portfolio reports');
        }

        const rows: CsvCell[][] = [];

        // ── Section 1: portfolio summary (always included) ────────────
        const summary = await getPortfolioSummary(ctx);
        rows.push(
            ['# Portfolio Summary'],
            ['Organization', summary.organizationSlug],
            ['Generated At', summary.generatedAt],
            ['Tenants Total', summary.tenants.total],
            ['Tenants Snapshotted', summary.tenants.snapshotted],
            ['Tenants Pending', summary.tenants.pending],
            ['Evidence Overdue', summary.evidence.overdue],
            ['Evidence Due Soon (7d)', summary.evidence.dueSoon7d],
            ['Tasks Overdue', summary.tasks.overdue],
            ['RAG Green', summary.rag.green],
            ['RAG Amber', summary.rag.amber],
            ['RAG Red', summary.rag.red],
            ['RAG Pending', summary.rag.pending],
        );

        // ── Section 2: tenant health table (always included) ─────────
        const health = await getPortfolioTenantHealth(ctx);
        rows.push(
            [],
            ['# Tenant Health'],
            ['Tenant', 'Slug', 'Snapshot Date', 'Overdue Evidence', 'RAG'],
            ...health.map((h) => [h.name, h.slug, csvDay(h.snapshotDate), h.overdueEvidence, h.rag ?? 'PENDING']),
        );

        // ── Drill-down section (only when canDrillDown) ──────────────
        // The "Non-Performing Practices" section left with the Practice
        // model in the GRC teardown; overdue evidence is what remains.
        if (ctx.permissions.canDrillDown) {
            const evidence = await getOverdueEvidenceAcrossOrg(ctx);

            rows.push(
                [],
                ['# Overdue Evidence'],
                ['Tenant', 'Slug', 'Title', 'Days Overdue', 'Status', 'Next Review Date'],
                ...evidence.map((e) => [e.tenantName, e.tenantSlug, e.title, e.daysOverdue, e.status, csvDay(e.nextReviewDate)]),
            );
        }

        const today = new Date().toISOString().slice(0, 10);
        return csvResponse(rows, resolveRequestLocale(), `${ctx.orgSlug}_portfolio_${today}.csv`);
    },
);
