/**
 * «Полета по землища» (agrent-ios #807): the current HARVEST year, in Sofia —
 * an autumn sowing belongs to the next harvest, so October on is next year's.
 */
import { currentHarvestYear } from '@/app-layer/usecases/fields-by-district';

describe('currentHarvestYear', () => {
    it('is the calendar year up to the end of September', () => {
        expect(currentHarvestYear(new Date('2026-09-30T12:00:00Z'))).toBe(2026);
        expect(currentHarvestYear(new Date('2026-01-15T12:00:00Z'))).toBe(2026);
    });

    it('is next year from October, as wheat sown then is next year’s harvest', () => {
        expect(currentHarvestYear(new Date('2026-10-01T12:00:00Z'))).toBe(2027);
        expect(currentHarvestYear(new Date('2026-12-21T12:00:00Z'))).toBe(2027);
    });

    it('reads the month in Sofia, not in UTC', () => {
        // 30 September 22:30 UTC is already 1 October in Sofia (UTC+3).
        expect(currentHarvestYear(new Date('2026-09-30T22:30:00Z'))).toBe(2027);
    });
});
