/**
 * Which months of Sentinel-2 NDVI a parcel still needs (#3582).
 */
import { monthsEndingAt, monthsToFetch, NDVI_MONTHS } from '@/app-layer/usecases/parcel-ndvi-months';

const now = new Date('2026-12-18T03:00:00Z');

describe('monthsEndingAt', () => {
    it('the twelve full months before this one, and this one', () => {
        const m = monthsEndingAt(now);
        expect(m).toHaveLength(NDVI_MONTHS);
        expect(m[0]).toBe('2025-12-01');
        expect(m[12]).toBe('2026-12-01');
    });

    it('crosses a year boundary from January', () => {
        expect(monthsEndingAt(new Date('2026-01-05T00:00:00Z'))[0]).toBe('2025-01-01');
    });
});

describe('monthsToFetch', () => {
    const all = monthsEndingAt(now);
    const row = (month: string, sceneId: string | null, checkedAt = '2026-12-16T03:00:00Z') =>
        ({ month, sceneId, acquiredOn: null, clearShare: null, checkedAt: new Date(checkedAt), meanNdvi: null });

    it('everything on a first look', () => {
        expect(monthsToFetch(all, [], now)).toEqual(all);
    });

    it('a month with a scene is never fetched again — except the current one, once a day', () => {
        const stored = all.map((m) => row(m, 'S2A_X'));
        expect(monthsToFetch(all, stored, now)).toEqual(['2026-12-01']);
        const freshCurrent = stored.map((r) => (r.month === '2026-12-01' ? { ...r, checkedAt: new Date('2026-12-18T01:00:00Z') } : r));
        expect(monthsToFetch(all, freshCurrent, now)).toEqual([]);
    });

    it('an empty month is looked at again only while it is recent', () => {
        const stored = all.map((m) => row(m, m === '2026-11-01' || m === '2026-01-01' ? null : 'S2A_X'));
        expect(monthsToFetch(all, stored, now)).toEqual(['2026-11-01', '2026-12-01']);
    });
});
