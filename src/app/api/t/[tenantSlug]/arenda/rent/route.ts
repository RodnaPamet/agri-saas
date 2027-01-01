/**
 * GET /api/t/{slug}/arenda/rent?year=2026 — «Рента за година» (#3636; owner,
 * 2026-12-21): each person's rent from the «Аренда» register, with paid and
 * due. `leaseId`, `locality` and `landCategory` narrow it; `format=csv` is
 * the same rows as a CSV for Bulgarian Excel (`writeCsv`). Read-only, authorised by
 * `assertCanRead` inside the usecase; the CSV also needs `reports.export`. An unreadable `year` is a 400.
 *
 * Not cached: the names are third parties' (the register is personal data,
 * as `/leases` is), and a cached roll would go on showing a payment as due.
 */
import type { NextRequest } from 'next/server';
import { getTenantCtx } from '@/app-layer/context';
import { assertCanExport } from '@/app-layer/policies/common';
import { getOwnerRentRoll, type OwnerRentRoll } from '@/app-layer/usecases/land-rent';
import { withApiErrorHandling } from '@/lib/errors/api';
import { jsonResponse } from '@/lib/api-response';
import { csvResponse } from '@/lib/http/csv-response';
import { readRentFilters } from '@/lib/arenda/rent-query';
import type { CsvCell } from '@/lib/reports/csv';

type Ctx = { params: Promise<{ tenantSlug: string }> };

function csvRows(roll: OwnerRentRoll): CsvCell[][] {
    return [
        [
            'Собственик',
            'Починал',
            'Парцели',
            'Площ (дка)',
            'Рента (EUR)',
            'Рента (кг)',
            'Рента в натура (EUR)',
            'Платено (EUR)',
            'Платено (кг)',
            'Остава (EUR)',
            'Остава (кг)',
        ],
        ...roll.owners.map((o) => [
            o.fullName,
            o.deceased ? 'да' : '',
            [...new Set(o.lines.map((l) => l.cadastralId))].join(' '),
            o.areaDca,
            o.rentEur,
            o.rentKg,
            o.rentKgInEur,
            o.paidEur,
            o.paidKg,
            o.dueEur,
            o.dueKg,
        ]),
    ];
}

export const GET = withApiErrorHandling(async (req: NextRequest, { params }: Ctx) => {
    const ctx = await getTenantCtx(await params, req);
    const search = req.nextUrl.searchParams;
    const csv = search.get('format') === 'csv';
    // The file is an export; the JSON is the screen's own figures.
    if (csv) assertCanExport(ctx);
    const filters = readRentFilters(search);
    const roll = await getOwnerRentRoll(ctx, filters);
    // Its headings are Bulgarian whoever reads it, and so is the way it is written.
    if (csv) return csvResponse(csvRows(roll), 'bg', `renta-${filters.seasonYear}.csv`);
    return jsonResponse(roll, { headers: { 'Cache-Control': 'private, no-store' } });
});
