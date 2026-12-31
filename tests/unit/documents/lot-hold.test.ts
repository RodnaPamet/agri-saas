/**
 * How long a file linked to a lot is kept (owner decision, 31 December 2026):
 * at least three years, and longer when the farm's own setting says so.
 */
import { addMonthsToDay, dayAfter } from '@/lib/documents/day-arithmetic';
import { expiryWithHold, heldUntil, lotHoldUntil } from '@/lib/documents/lot-hold';

const at = (iso: string) => new Date(iso);
const FULL_YEARS_MS = (from: Date) => new Date(from).setUTCFullYear(from.getUTCFullYear() + 3);

it('never ends before three full years, whatever the hour or the day of the link', () => {
    for (const iso of ['2026-12-31T23:30:00Z', '2026-12-31T00:00:00Z', '2027-03-28T01:00:00Z', '2027-10-31T00:30:00Z']) {
        const linked = at(iso);
        // The sweep may run from the first minute of the farm's day.
        const firstMinute = at(`${lotHoldUntil(linked)}T00:00:00+03:00`);
        expect(firstMinute.getTime()).toBeGreaterThanOrEqual(FULL_YEARS_MS(linked));
        expect(firstMinute.getTime() - FULL_YEARS_MS(linked)).toBeLessThan(2 * 24 * 60 * 60 * 1000);
    }
    // 23:30 UTC on the 31st is already the 1st in Bulgaria.
    expect(lotHoldUntil(at('2026-12-31T23:30:00Z'))).toBe('2030-01-02');
    // Three years from 29 February end with the last day of a February.
    expect(lotHoldUntil(at('2028-02-29T10:00:00Z'))).toBe('2031-03-01');
});

it('moves a sooner expiry, and leaves a later one or none at all', () => {
    const linked = at('2026-12-31T10:00:00Z');
    expect(expiryWithHold('2027-12-31', linked)).toBe('2030-01-01');
    expect(expiryWithHold('2031-12-31', linked)).toBe('2031-12-31');
    expect(expiryWithHold(null, linked)).toBeNull();
});

it('holds a file until that day and not on it', () => {
    const linked = at('2026-12-31T10:00:00Z');
    expect(heldUntil(linked, at('2029-12-31T21:59:00Z'))).toBe('2030-01-01');
    expect(heldUntil(linked, at('2029-12-31T22:01:00Z'))).toBeNull();
    expect(heldUntil(null)).toBeNull();
});

it('counts in calendar days', () => {
    expect(addMonthsToDay('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonthsToDay('2026-11-30', 36)).toBe('2029-11-30');
    expect([dayAfter('2027-02-28'), dayAfter('2028-02-28'), dayAfter('2026-12-31'), dayAfter('2026-04-30')]).toEqual(['2027-03-01', '2028-02-29', '2027-01-01', '2026-05-01']);
});
