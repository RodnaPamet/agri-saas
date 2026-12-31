/**
 * Integer arithmetic on `YYYY-MM-DD` day keys. Never `Date` arithmetic: the
 * concept is a calendar date, lexicographic order IS calendar order, and there
 * is no DST boundary to get wrong.
 */
import { farmToday } from '@/lib/calendar-day-key';

/** The farm's calendar day of an instant (Europe/Sofia, never the server's zone). */
export const farmDay = farmToday;

/** Days in a Gregorian month, so a 31st can be clamped into a 30-day month. */
function daysInMonth(year: number, month1: number): number {
    // month1 is 1-12. Day 0 of the NEXT month is the last day of this one,
    // and `Date.UTC` normalises the rollover at December for us.
    return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

const key = (year: number, month1: number, day: number) =>
    `${year}-${String(month1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

/** 31 January and one month is 28 (or 29) February, not 3 March. */
export function addMonthsToDay(dayKey: string, months: number): string {
    const [y, m, d] = dayKey.split('-').map(Number);
    const zeroBased = m - 1 + months;
    const year = y + Math.floor(zeroBased / 12);
    const month1 = (zeroBased % 12) + 1;
    return key(year, month1, Math.min(d, daysInMonth(year, month1)));
}

export function dayAfter(dayKey: string): string {
    const [y, m, d] = dayKey.split('-').map(Number);
    if (d < daysInMonth(y, m)) return key(y, m, d + 1);
    return m === 12 ? key(y + 1, 1, 1) : key(y, m + 1, 1);
}
