/**
 * The season and filters of «Рента за година» as they arrive in a URL. One
 * reading for the page's figures, its CSV and «Ведомост», so the three can
 * never be about different rows.
 */
import { codedBadRequest } from '@/lib/errors/types';

/** The `year` parameter; this calendar year when absent, a 400 when unreadable. */
export function readRentSeasonYear(search: URLSearchParams): number {
    const raw = search.get('year');
    if (raw === null) return new Date().getUTCFullYear();
    const seasonYear = Number(raw);
    if (!/^[0-9]{4}$/.test(raw) || seasonYear < 1990 || seasonYear > 2100) {
        throw codedBadRequest('REPORT_YEAR_INVALID', 'year must be a four-digit season year.');
    }
    return seasonYear;
}

export function readRentFilters(search: URLSearchParams) {
    return {
        seasonYear: readRentSeasonYear(search),
        leaseId: search.get('leaseId') || undefined,
        locality: search.get('locality') || undefined,
        landCategory: search.get('landCategory') || undefined,
    };
}
