/**
 * POST …/arenda/art70/pdf — «Заявление по чл. 70, ал. 1 от ППЗСПЗЗ» for one
 * землище (#3636). A POST because it carries the farmer's choice for every
 * парцел; it stores nothing. Needs `reports.export` and PDF_EXPORTS, as every
 * PDF route does.
 */
import { NextResponse } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanExport } from '@/app-layer/policies/common';
import { getArt70Document } from '@/app-layer/usecases/art70';
import { Art70DocumentSchema } from '@/app-layer/schemas/land-rent.schemas';
import { generateArt70Pdf } from '@/app-layer/reports/pdf/art70-application';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { requireFeature } from '@/lib/entitlements-server';
import { FEATURES } from '@/lib/entitlements';
import { withApiErrorHandling } from '@/lib/errors/api';
import { withValidatedBody } from '@/lib/validation/route';
import { contentDisposition } from '@/lib/http/content-disposition';

// PDFKit needs the Node runtime (stream/zlib/Buffer).
export const runtime = 'nodejs';
export const maxDuration = 60;

type Ctx = { params: Promise<{ tenantSlug: string }> };

export const POST = withApiErrorHandling(
    withValidatedBody(Art70DocumentSchema, async (req, { params }: Ctx, body) => {
        const ctx = await getTenantCtx(await params, req);
        assertCanExport(ctx);
        await assertFeatureEnabled('arenda.art70', ctx.userId);
        await requireFeature(ctx.tenantId, FEATURES.PDF_EXPORTS);
        const buf = await collectPdfBuffer(generateArt70Pdf(await getArt70Document(ctx, body)));
        return new NextResponse(new Uint8Array(buf), {
            headers: {
                'Content-Type': 'application/pdf',
                'Content-Disposition': contentDisposition(`zaiavlenie-chl70-${body.ekatte}-${body.farmingYear}-${body.farmingYear + 1}.pdf`),
                'Cache-Control': 'private, no-store',
            },
        });
    }),
);
