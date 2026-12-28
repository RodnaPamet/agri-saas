/** The карантинен срок as a rule (#4036). Every product here is invented. */
import { earliestOf, waitingOn, type SprayedParcel } from '@/lib/agriculture/waiting-period';

const spray = (sprayedOn: string, periodDays: number | null, over: Partial<SprayedParcel> = {}): SprayedParcel =>
    ({ parcelId: 'p1', parcel: 'Юг 1', product: 'Препарат А', sprayedOn, periodDays, ...over });

it('the first allowed day is the day of the spray plus its period, and is allowed', () => {
    expect(waitingOn('2026-06-20', [spray('2026-06-01', 20)])).toMatchObject({
        harvestFrom: '2026-06-21', waiting: [{ product: 'Препарат А', harvestFrom: '2026-06-21' }], unknown: [],
    });
    expect(waitingOn('2026-06-21', [spray('2026-06-01', 20)])).toMatchObject({ harvestFrom: null, waiting: [] });
});

it('counts days over a change of the clock and of the year', () => {
    expect(waitingOn('2026-04-10', [spray('2026-03-20', 30)]).harvestFrom).toBe('2026-04-19');
    expect(waitingOn('2027-01-01', [spray('2026-12-20', 14)]).harvestFrom).toBe('2027-01-03');
});

it('a period of no days stands in nobody\'s way, and an unrecorded one is said', () => {
    expect(waitingOn('2026-06-01', [spray('2026-06-01', 0)])).toMatchObject({ waiting: [], unknown: [] });
    const { waiting, unknown, harvestFrom } = waitingOn('2026-06-20', [spray('2026-06-01', null)]);
    expect([waiting, harvestFrom]).toEqual([[], null]);
    expect(unknown).toMatchObject([{ product: 'Препарат А', periodDays: null, harvestFrom: null }]);
    // Long gone: a spray of last season is not brought up at every harvest.
    expect(waitingOn('2026-12-01', [spray('2026-06-01', null)]).unknown).toEqual([]);
});

it('a spray after the harvest was not on the crop', () => {
    expect(waitingOn('2026-06-01', [spray('2026-06-02', 20), spray('2026-06-02', null)])).toMatchObject({ waiting: [], unknown: [] });
});

it('one spray on many parcels is said once, and the one that lasts longest comes first', () => {
    const { waiting, harvestFrom } = waitingOn('2026-06-10', [
        spray('2026-06-01', 14), spray('2026-06-01', 14, { parcelId: 'p2', parcel: 'Юг 2' }), spray('2026-06-01', 14),
        spray('2026-06-05', 30, { product: 'Препарат Б' }),
    ]);
    expect(waiting.map((w) => [w.product, w.parcels.map((p) => p.name)])).toEqual([['Препарат Б', ['Юг 1']], ['Препарат А', ['Юг 1', 'Юг 2']]]);
    expect(harvestFrom).toBe('2026-07-05');
});

it('a missing period beside a known one leaves no first allowed day, only «not before» (#4060)', () => {
    const both = waitingOn('2026-06-10', [spray('2026-06-01', 21), spray('2026-06-03', null)]);
    expect([both.harvestFrom, both.waiting.length, both.unknown.length]).toEqual([null, 1, 1]);
    expect(earliestOf(both.waiting)).toBe('2026-06-22');
    // On another parcel too: the day is for every parcel asked about.
    const apart = waitingOn('2026-06-10', [spray('2026-06-01', 21), { ...spray('2026-06-03', null), parcelId: 'other', parcel: 'Друг' }]);
    expect(apart.harvestFrom).toBeNull();
    expect(earliestOf([])).toBeNull();
});
