/** The diary's period in an address (#3897): whole days, on the farm's clock. */
import { diaryPeriod, diaryPeriodField } from '@/lib/journal/period';

it('a month is its first midnight to its last moment, in Bulgaria', () => {
    expect(diaryPeriod('2026-11-01|2026-11-30')).toEqual({
        occurredFrom: '2026-10-31T22:00:00.000Z', occurredTo: '2026-11-30T21:59:59.999Z',
    });
    // Summer time, and one day.
    expect(diaryPeriod('2026-07-05|2026-07-05')).toEqual({
        occurredFrom: '2026-07-04T21:00:00.000Z', occurredTo: '2026-07-05T20:59:59.999Z',
    });
});

it('one side, none, and turned round', () => {
    expect(diaryPeriod('2026-11-01|')).toEqual({ occurredFrom: '2026-10-31T22:00:00.000Z' });
    expect(diaryPeriod('|2026-11-01')).toEqual({ occurredTo: '2026-11-01T21:59:59.999Z' });
    for (const none of [undefined, null, '', '|']) expect(diaryPeriod(none)).toEqual({});
    expect(diaryPeriod('2026-11-30|2026-11-01')).toEqual(diaryPeriod('2026-11-01|2026-11-30'));
});

it('a day that is none is refused, never widened to everything', () => {
    for (const bad of ['2026-02-30|', 'november', '2026-11|2026-12']) {
        expect(diaryPeriodField.safeParse(bad).success).toBe(false);
    }
    expect(diaryPeriodField.parse(undefined)).toEqual({});
});
