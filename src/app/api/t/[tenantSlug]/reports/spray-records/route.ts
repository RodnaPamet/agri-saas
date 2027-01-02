/**
 * GET /api/t/{slug}/reports/spray-records?year=2026 — the year's sprayings as
 * Regulation (EU) 2023/564 has them (#4141). JSON says how many there are and what
 * is missing from which; `format=csv` is the file. Both need `reports.export`.
 */
import type { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getSprayRecords, sprayRecordRows } from '@/app-layer/reports/spray-records';
import { jsonResponse } from '@/lib/api-response';
import { withApiErrorHandling } from '@/lib/errors/api';
import { badRequest, codedNotFound } from '@/lib/errors/types';
import { csvResponse } from '@/lib/http/csv-response';

export const maxDuration = 60;

type Ctx = { params: Promise<{ tenantSlug: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    const search = req.nextUrl.searchParams;
    const asked = search.get('year') ?? '';
    if (!/^20\d{2}$/.test(asked)) throw badRequest('year is required, as YYYY (e.g. 2026)');
    const year = Number(asked);
    const records = await getSprayRecords(ctx, year);
    if (search.get('format') === 'csv') {
        // An empty table would read as «nothing was sprayed», as in the diary.
        if (records.length === 0) throw codedNotFound('REGISTER_EMPTY_FOR_PERIOD', 'No spraying was recorded in this year.', { reference: 'year' });
        return csvResponse(sprayRecordRows(records), 'bg', `dnevnik-${year}.csv`);
    }
    return jsonResponse(
        {
            year,
            records: records.length,
            incomplete: records
                .filter((r) => r.missing.length > 0)
                .map(({ day, productName, field, missing }) => ({ day, productName, field, missing })),
        },
        { headers: { 'Cache-Control': 'private, no-store' } },
    );
});
