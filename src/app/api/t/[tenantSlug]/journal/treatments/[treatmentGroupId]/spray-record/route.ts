/**
 * GET /api/t/{slug}/journal/treatments/{handle}/spray-record — «Изтегли Excel» of one
 * spraying (#4146): its rows as they are in the year's file (`/reports/spray-records`).
 * Needs `reports.export`.
 */
import type { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { getTreatmentSprayRecords, sprayRecordRows } from '@/app-layer/reports/spray-records';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import { withApiErrorHandling } from '@/lib/errors/api';
import { codedNotFound } from '@/lib/errors/types';
import { csvResponse } from '@/lib/http/csv-response';

export const maxDuration = 60;

type Ctx = { params: Promise<{ tenantSlug: string; treatmentGroupId: string }> };

export const GET = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: Ctx) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);
    await assertModuleEnabled(ctx, 'JOURNAL');
    const records = await getTreatmentSprayRecords(ctx, params.treatmentGroupId);
    if (records.length === 0) throw codedNotFound('TREATMENT_NOT_FOUND', 'No spraying is recorded under this handle.');
    return csvResponse(sprayRecordRows(records), 'bg', `dnevnik-${records[0].day}.csv`);
});
