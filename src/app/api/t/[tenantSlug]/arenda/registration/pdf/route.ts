/**
 * GET …/arenda/registration/pdf — what the farm has recorded for таблици 1 и 2
 * of the yearly анкетен формуляр (Наредба № 3 от 1999 г.; #4110). Needs
 * `reports.export` and PDF_EXPORTS, as every PDF route does.
 */
import { NextRequest, NextResponse } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanExport } from '@/app-layer/policies/common';
import { getFarmRegistration } from '@/app-layer/usecases/farm-registration';
import { generateFarmRegistrationPdf } from '@/app-layer/reports/pdf/farm-registration';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { farmToday } from '@/lib/calendar-day-key';
import { requireFeature } from '@/lib/entitlements-server';
import { FEATURES } from '@/lib/entitlements';
import { withApiErrorHandling } from '@/lib/errors/api';
import { contentDisposition } from '@/lib/http/content-disposition';

// PDFKit needs the Node runtime (stream/zlib/Buffer).
export const runtime = 'nodejs';
export const maxDuration = 60;

type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    assertCanExport(ctx);
    await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
    const data = await getFarmRegistration(ctx, farmToday());
    const buf = await collectPdfBuffer(generateFarmRegistrationPdf(data));
    return new NextResponse(new Uint8Array(buf), {
        headers: {
            'Content-Type': 'application/pdf',
            'Content-Disposition': contentDisposition(`anketen-formuliar-${data.farmingYear}-${data.farmingYear + 1}.pdf`),
            'Cache-Control': 'private, no-store',
        },
    });
});
