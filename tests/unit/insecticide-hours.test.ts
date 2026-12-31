/** Наредба № 13/2016, чл. 4, ал. 1, т. 1: insecticides from the ground, from sunset to 10:00 the next day (#4120). */
import { outsideInsecticideHours } from '@/lib/regulatory/insecticide-hours';

const PLEVEN = { lat: 43.4, lon: 24.6 };
const outside = (from: string, to: string) => outsideInsecticideHours(new Date(from), new Date(to), PLEVEN);

it.each([
    // Summer: Sofia is UTC+3 and the sun sets at about 21:07.
    ['until exactly 10:00', '2027-06-20T03:00:00Z', '2027-06-20T07:00:00Z', false],
    ['an hour past ten', '2027-06-20T03:00:00Z', '2027-06-20T08:00:00Z', true],
    ['at noon', '2027-06-20T09:00:00Z', '2027-06-20T11:00:00Z', true],
    ['an hour before sunset', '2027-06-20T17:00:00Z', '2027-06-20T20:00:00Z', true],
    ['from after sunset, over midnight, to ten', '2027-06-20T19:00:00Z', '2027-06-21T07:00:00Z', false],
    ['over midnight and past ten the next day', '2027-06-20T19:00:00Z', '2027-06-21T09:00:00Z', true],
])('%s', (_what, from, to, said) => expect(outside(from, to) !== null).toBe(said));

it('names the sunset of that day, on the farm’s clock', () => {
    expect(outside('2027-06-20T09:00:00Z', '2027-06-20T11:00:00Z')!.sunset).toMatch(/^21:0\d$/);
    expect(outside('2026-12-28T10:00:00Z', '2026-12-28T11:00:00Z')!.sunset).toMatch(/^16:[45]\d$/);
});
