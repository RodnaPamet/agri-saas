/**
 * `farmWallClockToInstant` / `farmWallClockOf` — the Sofia wall clock the
 * events console (#3078) reads and writes.
 *
 * Each case is paired across the DST boundary, because a fixed offset passes
 * whichever half of the year it happens to match. The DST-day cases are the
 * ones a single-pass offset read gets wrong: it samples the offset at the
 * wrong side of the switch.
 */
import { farmWallClockOf, farmWallClockToInstant, WALL_TIME_PATTERN } from '@/lib/calendar-day-key';

describe('farmWallClockToInstant', () => {
    it('summer is UTC+3', () => {
        expect(farmWallClockToInstant('2099-07-01', '09:00').toISOString()).toBe('2099-07-01T06:00:00.000Z');
    });

    it('winter is UTC+2', () => {
        expect(farmWallClockToInstant('2099-01-15', '09:00').toISOString()).toBe('2099-01-15T07:00:00.000Z');
    });

    it('the spring-forward day: 09:00 is already summer time', () => {
        // 2026-03-29: clocks go 03:00 → 04:00 EET→EEST.
        expect(farmWallClockToInstant('2026-03-29', '09:00').toISOString()).toBe('2026-03-29T06:00:00.000Z');
        // …and 01:00 is still winter time.
        expect(farmWallClockToInstant('2026-03-29', '01:00').toISOString()).toBe('2026-03-28T23:00:00.000Z');
    });

    it('the fall-back day: 09:00 is winter time again', () => {
        // 2026-10-25: clocks go 04:00 → 03:00.
        expect(farmWallClockToInstant('2026-10-25', '09:00').toISOString()).toBe('2026-10-25T07:00:00.000Z');
    });

    it('midnight lands on the previous UTC day', () => {
        expect(farmWallClockToInstant('2099-07-01', '00:00').toISOString()).toBe('2099-06-30T21:00:00.000Z');
    });
});

describe('farmWallClockOf', () => {
    it.each([
        ['2099-07-01T06:00:00.000Z', '2099-07-01', '09:00'],
        ['2099-01-15T07:00:00.000Z', '2099-01-15', '09:00'],
        // Midnight renders 00:00, never 24:00 (an Intl quirk under hour12:false).
        ['2099-06-30T21:00:00.000Z', '2099-07-01', '00:00'],
        ['2099-01-15T22:30:00.000Z', '2099-01-16', '00:30'],
    ])('%s → %s %s', (iso, dayKey, time) => {
        expect(farmWallClockOf(iso)).toEqual({ dayKey, time });
    });

    it('round-trips through farmWallClockToInstant', () => {
        for (const [day, hhmm] of [
            ['2099-07-01', '09:00'],
            ['2099-12-31', '23:59'],
            ['2026-03-29', '05:15'],
            ['2026-10-25', '18:40'],
        ]) {
            const instant = farmWallClockToInstant(day, hhmm);
            expect(farmWallClockOf(instant)).toEqual({ dayKey: day, time: hhmm });
        }
    });
});

describe('WALL_TIME_PATTERN', () => {
    it.each(['00:00', '09:05', '23:59'])('accepts %s', (v) => expect(WALL_TIME_PATTERN.test(v)).toBe(true));
    it.each(['9:00', '24:00', '12:60', '12.30', ''])('refuses %s', (v) => expect(WALL_TIME_PATTERN.test(v)).toBe(false));
});
