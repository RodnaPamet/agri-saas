/**
 * A CSV download: the only place a route may send one from, so every file is
 * written by `writeCsv`. Never cached: each holds somebody's own figures.
 */
import { NextResponse } from 'next/server';
import { contentDisposition } from '@/lib/http/content-disposition';
import type { Locale } from '@/lib/i18n/locales';
import { writeCsv, type CsvCell } from '@/lib/reports/csv';

export function csvResponse(rows: readonly (readonly CsvCell[])[], locale: Locale, fileName: string): NextResponse {
    return new NextResponse(writeCsv(rows, locale), {
        headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': contentDisposition(fileName),
            'Cache-Control': 'private, no-store',
        },
    });
}
