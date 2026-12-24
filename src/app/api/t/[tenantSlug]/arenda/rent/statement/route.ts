/**
 * GET …/arenda/rent/statement?year=2026 — «Ведомост»: «Рента за година» on
 * paper, a row per person with room to sign. Takes the page's own filters.
 * Needs `reports.export` and PDF_EXPORTS, as every PDF route does.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanExport } from '@/app-layer/policies/common';
import { getOwnerRentRoll } from '@/app-layer/usecases/land-rent';
import { getRentPayer } from '@/app-layer/usecases/rent-payouts';
import { generateRentStatementPdf } from '@/app-layer/reports/pdf/rent-statement';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { requireFeature } from '@/lib/entitlements-server';
import { FEATURES } from '@/lib/entitlements';
import { withApiErrorHandling } from '@/lib/errors/api';
import { contentDisposition } from '@/lib/http/content-disposition';
import { readRentFilters } from '@/lib/arenda/rent-query';

// PDFKit needs the Node runtime (stream/zlib/Buffer).
export const runtime = 'nodejs';
export const maxDuration = 60;

type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    assertCanExport(ctx);
    const filters = readRentFilters(req.nextUrl.searchParams);
    await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
    const [roll, payer] = await Promise.all([getOwnerRentRoll(ctx, filters), getRentPayer(ctx)]);
    const buf = await collectPdfBuffer(generateRentStatementPdf({ roll, payer, filters }));
    return new NextResponse(new Uint8Array(buf), {
        headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': contentDisposition(`vedomost-renta-${filters.seasonYear}.pdf`),
            'Cache-Control': 'private, no-store',
        },
    });
});
