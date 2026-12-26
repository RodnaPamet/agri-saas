/**
 * GET /api/t/[tenantSlug]/reports/rent-roll
 *
 * The tenant rent roll & obligations (roadmap 3/3). Default → JSON; `?format=csv`
 * → a UTF-8 (BOM'd) CSV of rent-by-lessor; `?format=pdf` → the Cyrillic PDF.
 * Read-only; the two files also need `reports.export` (`assertCanExport`).
 * Authorised via `assertCanRead` inside `getRentRoll` (reports are not
 * a `requirePermission` route root).
 *
 * Never cached, in any format: the names and ЕИК are third parties'.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanExport } from '@/app-layer/policies/common';
import { getRentRoll } from '@/app-layer/usecases/rent-roll';
import { generateRentRollPdf } from '@/app-layer/reports/pdf/rent-roll';
import { REPORT_DAYS } from '@/lib/agro/lease-expiry';
import { requireFeature } from '@/lib/entitlements-server';
import { FEATURES } from '@/lib/entitlements';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { contentDisposition } from '@/lib/http/content-disposition';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { escapeCSV } from '@/lib/reports/csv-escape';
import { rentTotalSuffix } from '@/lib/agro/rent-units';

// PDFKit needs the Node runtime (stream/zlib/Buffer).
export const runtime = 'nodejs';
export const maxDuration = 60;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

type Ctx = { params: Promise<{ tenantSlug: string }> };

/**
 * One CSV cell. Text goes through the shared `escapeCSV`, which neutralises a
 * leading `= + - @ \t \r` (#3216): `lessorName`, `lessorEik` and `rentUnit`
 * are free text any writer in the farm can enter, and this route used a local
 * quoter that did not, so a lessor named `=HYPERLINK(...)` ran as a formula in
 * the owner's spreadsheet. NUMBERS are written as they are, because the same
 * neutralisation would turn a negative `outstanding` (an overpayment) into
 * text — and a number cannot carry a formula.
 */
function csvCell(v: string | number | null): string {
    if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
    return escapeCSV(v);
}

export const GET = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: Ctx) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    const url = new URL(req.url);
    const format = url.searchParams.get('format');
    const locationId = url.searchParams.get('locationId') ?? undefined;

    // A file is an export; the JSON is the screen's own figures.
    if (format === 'pdf' || format === 'csv') assertCanExport(ctx);

    if (format === 'pdf') {
        // Plan check: PDF exports require PDF_EXPORTS (TRIAL+), matching every
        // other PDF route. A client-side gate alone would be cosmetic.
        await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
        const doc = await generateRentRollPdf(ctx, { locationId });
        const buf = await collectPdfBuffer(doc);
        return new NextResponse(new Uint8Array(buf), {
            headers: {
                'Content-Type': 'application/pdf',
                'Content-Disposition': contentDisposition('rent-roll.pdf'),
                ...NO_STORE,
            },
        });
    }

    const data = await getRentRoll(ctx, { expiringWithinDays: REPORT_DAYS, locationId });

    if (format === 'csv') {
        // One row per (lessor × unit) — the unit column is now truthful for the
        // row's own figures, and paid/outstanding settle the same unit.
        const rows = [
            ['Собственик', 'ЕИК', 'Договори', 'Площ (дка)', 'Рента/сезон', 'Единица', 'Платено', 'Оставащо', 'Платено в друга единица'],
            ...data.byLessor.map((l) => [
                l.lessorName,
                l.lessorEik ?? '',
                l.leaseCount,
                l.leasedDca,
                l.rentTotal ?? '',
                l.rentUnit ?? '',
                l.paid,
                l.outstanding,
                l.paidOther.map((o) => `${o.amount} ${rentTotalSuffix(o.unit)}`).join('; '),
            ]),
        ];
        const csv = '﻿' + rows.map((r) => r.map(csvCell).join(',')).join('\n');
        return new NextResponse(csv, {
            headers: {
                'Content-Type': 'text/csv; charset=utf-8',
                'Content-Disposition': contentDisposition('rent-roll.csv'),
                ...NO_STORE,
            },
        });
    }

    return jsonResponse(data, { headers: NO_STORE });
});
