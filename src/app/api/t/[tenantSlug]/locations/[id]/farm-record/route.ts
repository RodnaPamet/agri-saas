/**
 * POST /api/t/[tenantSlug]/locations/[id]/farm-record
 *
 * Generates the Bulgarian БАБХ "ДНЕВНИК за проведените растителнозащитни
 * мероприятия и торене" for a location + date range, and returns it as
 * `application/pdf`. With `{ save: true }` it also persists the PDF as a
 * FileRecord (domain 'reports') and returns `{ fileRecordId, fileName }`.
 *
 * Generating is a READ plus `reports.export`, both asked inside the generator —
 * matching the reports/pdf/generate + year-on-farm privilege model (no
 * `requirePermission`; reports are not a privileged route root). SAVING is a
 * write into the farm-records register, so it asks for write access here. The
 * gate is on the route and not in `saveFarmRecordDiary`, which the
 * auto-generation job shares.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanWrite } from '@/app-layer/policies/common';
import {
    generateFarmRecordDiaryPdf,
    saveFarmRecordDiary,
} from '@/app-layer/reports/pdf/farm-record-diary';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { contentDisposition } from '@/lib/http/content-disposition';
import { collectPdfBuffer } from '@/app-layer/reports/pdf/collect-buffer';
import { FarmRecordGenerateSchema } from '@/lib/schemas';



// Force Node.js runtime — PDFKit needs stream, zlib, Buffer.
export const runtime = 'nodejs';
export const maxDuration = 60;

export const POST = withApiErrorHandling(
    async (
        req: NextRequest,
        { params: paramsPromise }: { params: Promise<{ tenantSlug: string; id: string }> },
    ) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const body = FarmRecordGenerateSchema.parse(await req.json());

        // save:true → persist to the location's Farm-records register (the
        // shared seam the auto-generation job also uses).
        if (body.save) {
            assertCanWrite(ctx);
            const saved = await saveFarmRecordDiary(ctx, {
                locationId: params.id,
                from: body.from,
                to: body.to,
            });
            return jsonResponse(saved);
        }

        const pdfDoc = await generateFarmRecordDiaryPdf(ctx, {
            locationId: params.id,
            from: body.from,
            to: body.to,
        });
        const pdfBuffer = await collectPdfBuffer(pdfDoc);
        const fileName = `dnevnik-${params.id}.pdf`;

        return new Response(new Uint8Array(pdfBuffer), {
            status: 200,
            headers: {
                'Content-Type': 'application/pdf',
                'Content-Disposition': contentDisposition(fileName),
                'Cache-Control': 'no-store',
                'Content-Length': String(pdfBuffer.length),
            },
        });
    },
);
