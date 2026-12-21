/**
 * GET /api/t/{slug}/reports/fields-by-district?year=2026 — «Полета по
 * землища» (agrent-ios #807): the farm's fields by землище for one harvest
 * year, and the sown area per year. Read-only; authorised by `assertCanRead`
 * inside the usecase, as every report is. An unreadable `year` is a 400.
 */
import { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getFieldsByDistrict } from '@/app-layer/usecases/fields-by-district';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedBadRequest } from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';

export const GET = withApiErrorHandling(
    async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string }> }) => {
        const params = await paramsPromise;
        const ctx = await getTenantCtx(params, req);
        const raw = req.nextUrl.searchParams.get('year');
        let year: number | undefined;
        if (raw !== null) {
            year = Number(raw);
            if (!/^[0-9]{4}$/.test(raw) || year < 1990 || year > 2100) {
                throw codedBadRequest('REPORT_YEAR_INVALID', 'year must be a four-digit harvest year.');
            }
        }
        const report = await getFieldsByDistrict(ctx, { year });
        return jsonResponse(report, { headers: { 'Cache-Control': 'private, no-store' } });
    },
);
