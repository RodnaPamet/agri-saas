import { cropSeasonLine } from '@/lib/agro/crop-season';

const now = (crop: string, day: string) => cropSeasonLine(crop, day)?.split('. Now: ')[1];

describe('cropSeasonLine', () => {
    it('knows wheat is far from harvest in December', () => {
        expect(cropSeasonLine('wheat', '2026-12-26')).toBe(
            'wheat: sown 09-25 to 11-10, harvested 06-15 to 07-31. Now: in the ground and growing, harvest is about 24 weeks away',
        );
    });

    it('follows one crop through the year', () => {
        expect(now('wheat', '2026-10-05')).toBe('sowing time');
        expect(now('wheat', '2027-06-08')).toBe('in the ground and growing, harvest is about 1 weeks away');
        expect(now('wheat', '2027-07-01')).toBe('harvest time');
        expect(now('wheat', '2027-08-20')).toBe('NOT in the ground, next sowing is about 5 weeks away');
    });

    it('knows a spring crop is not in the ground in winter, across the new year', () => {
        expect(now('sunflower', '2026-12-26')).toBe('NOT in the ground, next sowing is about 13 weeks away');
        expect(now('maize', '2027-02-29')).toMatch(/^NOT in the ground/);
        expect(now('sunflower', '2027-06-01')).toMatch(/^in the ground and growing/);
    });

    it('follows peas and lentils to their harvest', () => {
        expect(now('peas', '2027-05-20')).toBe('in the ground and growing, harvest is about 5 weeks away');
        expect(now('peas', '2027-07-05')).toBe('harvest time');
        expect(now('lentils', '2027-06-10')).toBe('in the ground and growing, harvest is about 4 weeks away');
        expect(now('lentils', '2027-08-01')).toBe('harvest time');
    });

    it('states only the dates it has, and nothing for a crop without any', () => {
        // Oats: the calendar has no harvest window for them.
        expect(cropSeasonLine('oats', '2026-12-26')).toMatch(/^oats: sown \d\d-\d\d to \d\d-\d\d$/);
        expect(cropSeasonLine('grass', '2026-12-26')).toBeNull();
    });
});
