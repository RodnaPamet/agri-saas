/**
 * The season rule by itself (owner decisions 2026-12-13 and 2026-12-24). What
 * it does to real rows is `tests/integration/harvest-lineage-corrections.test.ts`.
 */
import {
    derivationSeasonState,
    endOfFarmDay,
    farmDayOf,
    harvestDerivationWindow,
    lotsConsumedInSeason,
    previousHarvestOf,
    readDerivationWindow,
} from '@/lib/inventory/harvest-season';

const at = (day: string, time = '00:00') => new Date(`${day}T${time}:00.000Z`);
const load = (day: string, itemId: string | null = 'wheat', time = '00:00') => ({ day, itemId, at: at(day, time) });
const previous = (harvests: ReturnType<typeof load>[], day: string, itemId = 'wheat') =>
    previousHarvestOf(harvests, { day, itemId })?.toISOString().slice(0, 10) ?? null;

describe('previousHarvestOf', () => {
    it('is null for the first harvest on record', () => {
        expect(previous([], '2025-08-01')).toBeNull();
        expect(previous([load('2025-08-01'), load('2025-09-01')], '2025-08-01')).toBeNull();
    });

    it('takes loads within 30 days as one harvest, and 31 days as another', () => {
        expect(previous([load('2025-07-02')], '2025-08-01')).toBeNull(); // 30 days
        expect(previous([load('2025-07-01')], '2025-08-01')).toBe('2025-07-01'); // 31 days
    });

    it('measures the gap from the previous load, not from the first', () => {
        const picks = [load('2025-06-01'), load('2025-06-26'), load('2025-07-21')];
        expect(previous(picks, '2025-08-15')).toBeNull();
        expect(previous([load('2024-08-01'), ...picks], '2025-08-15')).toBe('2024-08-01');
    });

    it('ends the season at another crop, whose loads do not split this harvest', () => {
        expect(previous([load('2025-07-20', 'barley')], '2025-08-01')).toBe('2025-07-20');
        // Wheat either side of a barley load is still one wheat harvest.
        const mixed = [load('2025-05-01', 'peas'), load('2025-07-10'), load('2025-07-15', 'barley')];
        expect(previous(mixed, '2025-07-20')).toBe('2025-05-01');
    });

    it('takes a harvest that names no crop as the same one within the gap, and as an end beyond it', () => {
        expect(previous([load('2025-07-20', null)], '2025-08-01')).toBeNull();
        expect(previous([load('2024-08-01', null)], '2025-08-01')).toBe('2024-08-01');
    });

    it('never lets harvests of one day bound each other, and uses the latest instant of an earlier day', () => {
        expect(previous([load('2025-08-01', 'barley', '07:00')], '2025-08-01')).toBeNull();
        const twice = [load('2024-08-01', 'wheat', '07:00'), load('2024-08-01', 'barley', '15:00')];
        expect(previousHarvestOf(twice, { day: '2025-08-01', itemId: 'wheat' })).toEqual(at('2024-08-01', '15:00'));
    });
});

describe('the farm day', () => {
    it('is Sofia’s, so a harvest typed as a date holds the whole day’s work', () => {
        expect(farmDayOf(at('2025-07-31', '21:30'))).toBe('2025-08-01');
        expect(endOfFarmDay(at('2025-08-01'))).toEqual(at('2025-08-01', '21:00'));
        // Winter time.
        expect(endOfFarmDay(at('2025-12-01'))).toEqual(at('2025-12-01', '22:00'));
    });

    it('bounds the season as (previous harvest, end of the day], newest use first, each lot once', () => {
        const uses = [
            { lotId: 'old', at: at('2024-08-01', '06:00') },
            { lotId: 'same-day-after', at: at('2024-08-01', '12:00') },
            { lotId: 'spring', at: at('2025-04-01') },
            { lotId: 'spring', at: at('2025-05-01') },
            { lotId: 'morning', at: at('2025-08-01', '06:00') },
            { lotId: 'next-day', at: at('2025-08-01', '21:00') },
        ];
        expect(lotsConsumedInSeason(uses, { after: at('2024-08-01', '06:00'), harvestedAt: at('2025-08-01') })).toEqual([
            'morning',
            'spring',
            'same-day-after',
        ]);
        expect(lotsConsumedInSeason(uses, { after: null, harvestedAt: at('2025-08-01') })).toContain('old');
    });
});

describe('what a link may be called', () => {
    const lotWith = (window: Record<string, unknown> | null, parcel: string | null = 'p1') => ({
        ...(parcel ? { harvestedFromParcelId: parcel } : {}),
        ...(window ? { derivationWindow: window } : {}),
    });
    const v2 = (over: Partial<Parameters<typeof harvestDerivationWindow>[0]> = {}) =>
        harvestDerivationWindow({ previousHarvestAt: at('2024-08-01'), harvestedAt: at('2025-08-01'), truncated: false, ...over });

    it('is bounded only when a season began somewhere', () => {
        expect(derivationSeasonState(lotWith(v2()), 'x')).toBe('BOUNDED');
        expect(derivationSeasonState(lotWith(v2({ previousHarvestAt: null })), 'x')).toBe('NO_EARLIER_HARVEST');
        expect(derivationSeasonState(lotWith(null), 'x')).toBe('NOT_BOUNDED');
        expect(derivationSeasonState(null, 'x')).toBe('NOT_BOUNDED');
    });

    it('names a chosen source and one the season no longer holds, the choice first', () => {
        const window = v2({ explicitParentLotIds: ['c'], outsideParentLotIds: ['c', 'o'] });
        expect(derivationSeasonState(lotWith(window), 'c')).toBe('CHOSEN');
        expect(derivationSeasonState(lotWith(window), 'o')).toBe('OUTSIDE_SEASON');
        // No field on record: nothing was linked but what a person named.
        expect(derivationSeasonState(lotWith(v2({ previousHarvestAt: null }), null), 'x')).toBe('CHOSEN');
    });

    it('reads the markers written before this rule, and refuses one it does not know', () => {
        const v1 = lotWith({ version: 1, previousHarvestAt: '2024-08-01T00:00:00.000Z' });
        expect(derivationSeasonState(v1, 'x')).toBe('BOUNDED');
        expect(derivationSeasonState(lotWith({ version: 1, previousHarvestAt: null }), 'x')).toBe('NO_EARLIER_HARVEST');
        expect(readDerivationWindow(lotWith({ version: 9, previousHarvestAt: null }))).toBeNull();
        expect(derivationSeasonState(lotWith({ version: 9 }), 'x')).toBe('NOT_BOUNDED');
    });

    it('round-trips what was written', () => {
        const window = v2({ truncated: true, explicitParentLotIds: ['b', 'a'], outsideParentLotIds: ['z'] });
        expect(readDerivationWindow(lotWith(JSON.parse(JSON.stringify(window))))).toEqual(window);
        expect(window.explicitParentLotIds).toEqual(['a', 'b']);
    });
});
