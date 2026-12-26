/**
 * GET …/arenda/rent/payouts/{payoutId}/receipt — «Разписка» for one payout, a
 * PDF to print and sign. Needs `reports.export` and PDF_EXPORTS, as every PDF
 * route does.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanExport } from '@/app-layer/policies/common';
import { getRentPayer, getRentPayoutReceipt } from '@/app-layer/usecases/rent-payouts';
import { generateRentReceiptPdf } from '@/app-layer/reports/pdf/rent-receipt';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { requireFeature } from '@/lib/entitlements-server';
import { FEATURES } from '@/lib/entitlements';
import { withApiErrorHandling } from '@/lib/errors/api';
import { contentDisposition } from '@/lib/http/content-disposition';

// PDFKit needs the Node runtime (stream/zlib/Buffer).
export const runtime = 'nodejs';
export const maxDuration = 60;

type Ctx = { params: Promise<{ tenantSlug: string; payoutId: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: Ctx) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    assertCanExport(ctx);
    await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
    const [{ payout, ownerName }, payer] = await Promise.all([
        getRentPayoutReceipt(ctx, params.payoutId),
        getRentPayer(ctx),
    ]);
    const buf = await collectPdfBuffer(generateRentReceiptPdf({ payout, ownerName, payer }));
    return new NextResponse(new Uint8Array(buf), {
        headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': contentDisposition(`razpiska-${payout.number}.pdf`),
            'Cache-Control': 'private, no-store',
        },
    });
});
