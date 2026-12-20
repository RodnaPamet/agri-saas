/**
 * ЕПОРД takes whole hours on the farm's clock (#3620), so the web form builds
 * its instants in Europe/Sofia whatever zone the browser is in.
 */
import { dayKeyOf, epordInstant } from '@/lib/regulatory/epord-time';
import { epordDateTime, epordNumber } from '@/app/t/[tenantSlug]/(app)/journal/epord/EpordClient';

describe('epordInstant', () => {
    it('reads the hour on the farm clock, winter and summer', () => {
        expect(epordInstant('2026-12-24', 7)).toBe('2026-12-24T05:00:00.000Z'); // UTC+2
        expect(epordInstant('2027-06-10', 7)).toBe('2027-06-10T04:00:00.000Z'); // UTC+3
    });

    it('takes 24 as the next midnight, and is on the hour either side of a clock change', () => {
        expect(epordInstant('2026-12-24', 24)).toBe('2026-12-24T22:00:00.000Z');
        // 29 March 2026: clocks go forward at 03:00 local.
        expect(epordInstant('2026-03-29', 2)).toBe('2026-03-29T00:00:00.000Z');
        expect(epordInstant('2026-03-29', 5)).toBe('2026-03-29T02:00:00.000Z');
    });

    it("keys a date picker's UTC-midnight value to its day", () => {
        expect(dayKeyOf(new Date(Date.UTC(2026, 11, 24)))).toBe('2026-12-24');
    });
});

describe("ЕПОРД's own formats", () => {
    it('writes the date and time as its picker shows them, on the farm clock', () => {
        expect(epordDateTime('2026-12-24T05:00:00.000Z')).toBe('24.12.2026 07:00');
    });

    it('writes a decare figure with a dot and at most two decimals', () => {
        expect(epordNumber(107.909)).toBe('107.91');
        expect(epordNumber(12)).toBe('12');
    });
});
