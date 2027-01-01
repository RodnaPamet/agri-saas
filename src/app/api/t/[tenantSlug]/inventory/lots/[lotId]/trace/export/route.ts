/**
 * GET …/inventory/lots/{lotId}/trace/export?format=pdf|csv[&documents=names] —
 * the lot trace as a file, in the reader's language. Needs `reports.export`; the PDF also needs
 * PDF_EXPORTS, as every PDF route does. Another farm's lot is not found.
 *
 * Linked documents are counted. They are named only with `documents=names`, which
 * a person ticks: the file leaves the farm, and such a name is often a person's.
 * It gives a role that may not see documents nothing: the file says so instead.
 *
 * An incomplete trace says so in the file's name, on each page and on each row.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanExport } from '@/app-layer/policies/common';
import { lotTraceCsv } from '@/app-layer/reports/lot-trace/csv';
import { gatherLotTraceReport, type LotTraceReport } from '@/app-layer/reports/lot-trace/report';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { generateLotTracePdf } from '@/app-layer/reports/pdf/lot-trace';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { farmToday } from '@/lib/calendar-day-key';
import { FEATURES } from '@/lib/entitlements';
import { requireFeature } from '@/lib/entitlements-server';
import { withApiErrorHandling } from '@/lib/errors/api';
import { contentDisposition } from '@/lib/http/content-disposition';
import { LOT_TRACE_EXPORT_LIMIT } from '@/lib/security/rate-limit';
import { enforceRateLimit } from '@/lib/security/rate-limit-middleware';

// PDFKit needs the Node runtime (stream/zlib/Buffer).
export const runtime = 'nodejs';
export const maxDuration = 60;

type Ctx = { params: Promise<{ tenantSlug: string; lotId: string }> };

const Query = z.object({ format: z.enum(['pdf', 'csv']), documents: z.literal('names').optional() });

function fileName({ lotCode, state }: LotTraceReport, format: string): string {
    // By character, not by code unit: half of an emoji cannot be sent in a header.
    const code = [...lotCode.replace(/[\\/]/g, '-')].slice(0, 80).join('');
    return `trace-${code}-${farmToday()}${state === 'followed' ? '' : '-incomplete'}.${format}`;
}

export const GET = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: Ctx) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    assertCanExport(ctx);
    // Inline: the wrapper's `rateLimit` option does not apply to a GET.
    const limited = await enforceRateLimit(req, { scope: 'lot-trace-export', config: LOT_TRACE_EXPORT_LIMIT, userId: ctx.userId });
    if (limited.response) return limited.response;
    await assertModuleEnabled(ctx, 'INVENTORY');
    const { format, documents } = Query.parse(Object.fromEntries(req.nextUrl.searchParams));
    const options = { documentNames: documents === 'names' };
    const send = (body: BodyInit, type: string, report: LotTraceReport) =>
        new NextResponse(body, {
            headers: {
                'Content-Type': type,
                'Content-Disposition': contentDisposition(fileName(report, format)),
                'Cache-Control': 'private, no-store',
            },
        });

    if (format === 'csv') {
        const report = await gatherLotTraceReport(ctx, params.lotId, options);
        return send(lotTraceCsv(report), 'text/csv; charset=utf-8', report);
    }
    await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
    const { doc, report } = await generateLotTracePdf(ctx, params.lotId, options);
    return send(new Uint8Array(await collectPdfBuffer(doc)), 'application/pdf', report);
});
