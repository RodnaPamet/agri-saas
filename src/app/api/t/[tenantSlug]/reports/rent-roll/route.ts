/**
 * GET /api/t/[tenantSlug]/reports/rent-roll
 *
 * The tenant rent roll & obligations (roadmap 3/3). Default → JSON; `?format=csv`
 * → a CSV of rent-by-lessor, for Bulgarian Excel (`writeCsv`); `?format=pdf` → the Cyrillic PDF.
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
import { csvResponse } from '@/lib/http/csv-response';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { csvNumber, type CsvCell } from '@/lib/reports/csv';
import { rentTotalSuffix } from '@/lib/agro/rent-units';

// PDFKit needs the Node runtime (stream/zlib/Buffer).
export const runtime = 'nodejs';
export const maxDuration = 60;

const NO_STORE = { 'Cache-Control': 'private, no-store' };

type Ctx = { params: Promise<{ tenantSlug: string }> };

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
        const rows: CsvCell[][] = [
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
                l.paidOther.map((o) => `${csvNumber(o.amount, 'bg')} ${rentTotalSuffix(o.unit)}`).join('; '),
            ]),
        ];
        // Its headings are Bulgarian whoever reads it, and so is the way it is written.
        return csvResponse(rows, 'bg', 'rent-roll.csv');
    }

    return jsonResponse(data, { headers: NO_STORE });
});
