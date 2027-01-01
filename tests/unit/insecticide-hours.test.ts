/** Наредба № 13/2016, чл. 4, ал. 1, т. 1: insecticides from the ground, from sunset to 10:00 the next day (#4120). */
import { outsideInsecticideHours, type FieldBox } from '@/lib/regulatory/insecticide-hours';

const at = (lat: number, lon: number): FieldBox => ({ west: lon, south: lat, north: lat });
const PLEVEN = at(43.4, 24.6);
const outside = (from: string, to: string, fields: FieldBox[] = [PLEVEN], someHaveNoOutline = false) =>
    outsideInsecticideHours(new Date(from), new Date(to), fields, someHaveNoOutline);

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

/** The finding of 1 January 2027: only the first field was asked. */
describe('every field counts', () => {
    // 10 January 2027, from 17:00. The sun sets before five by the sea, and after it in the west.
    const FIVE: [string, string] = ['2027-01-10T15:00:00Z', '2027-01-10T17:00:00Z'];
    const SEA = at(43.4, 28.4);
    const WEST = at(43.9, 22.7);

    it('one still in daylight is enough, wherever it stands in the list', () => {
        expect(outside(...FIVE, [SEA])).toBeNull();
        const west = outside(...FIVE, [WEST]);
        expect(west).toEqual({ sunset: expect.stringMatching(/^17:[0-3]\d$/), unverified: false });
        expect(outside(...FIVE, [SEA, WEST])).toEqual(west);
        expect(outside(...FIVE, [WEST, SEA])).toEqual(west);
    });

    it('a field with no outline is not verified, beside others too, and never silent', () => {
        const country = outside(...FIVE, [], true);
        expect(country).toMatchObject({ unverified: true });
        expect(outside(...FIVE, [SEA], true)).toEqual(country);
        // No field is later than what is said of the country.
        expect(country!.sunset >= outside(...FIVE, [WEST])!.sunset).toBe(true);
        // What is known to be outside is said as known.
        expect(outside(...FIVE, [WEST], true)).toMatchObject({ unverified: false });
        // Dark in the whole country, and before ten: nothing to say.
        expect(outside('2027-01-10T18:00:00Z', '2027-01-11T08:00:00Z', [], true)).toBeNull();
    });

    it('a start at the time shown is after sunset', () => {
        for (let day = 1; day <= 28; day += 1) {
            const date = `2027-02-${String(day).padStart(2, '0')}`;
            const { sunset } = outside(`${date}T10:00:00Z`, `${date}T11:00:00Z`)!;
            // Sofia is UTC+2 in February.
            const shown = new Date(Date.parse(`${date}T${sunset}:00Z`) - 2 * 3_600_000).toISOString();
            expect(outside(shown, `${date}T20:00:00Z`)).toBeNull();
        }
    });
});
