/**
 * The season's rent arithmetic (#3636): where a contract's payments and a
 * person's payouts land. No database: the rows are built here.
 */
import { computeRentSeason, isPaidPerPerson, type SeasonLease, type SeasonPayout } from '@/lib/arenda/rent-season';
import { holdingsByProperty, type HeirRow, type ShareRow } from '@/lib/arenda/ideal-shares';
import { RENT_UNIT_EUR, RENT_UNIT_KG } from '@/lib/agro/rent-units';

const property = (id: string, areaDca: number | null = 10, rate: number | null = null) => ({
    id,
    cadastralId: `00000.${id}`,
    locality: null,
    landCategory: null,
    areaDca,
    rate,
});
const lease = (over: Partial<SeasonLease> & { id: string }): SeasonLease => ({
    unit: RENT_UNIT_EUR,
    rate: 10,
    properties: [],
    paid: 0,
    ...over,
});
const share = (ownerId: string, propertyId: string, n = 1, d = 1): ShareRow => ({ ownerId, propertyId, n, d });

function season(
    leases: SeasonLease[],
    shares: ShareRow[],
    payouts: SeasonPayout[] = [],
    people = ['a', 'b'],
    { deceased = [], heirs = [] }: { deceased?: string[]; heirs?: HeirRow[] } = {},
) {
    return computeRentSeason({
        leases,
        readings: holdingsByProperty(people.map((id) => ({ id, deceased: deceased.includes(id) })), shares, heirs),
        people: new Set(people),
        payouts,
    });
}
const paidOn = (s: ReturnType<typeof season>, ownerId: string) =>
    s.lines.filter((l) => l.ownerId === ownerId).map((l) => ({ at: l.propertyId, contract: l.contractPaid, payout: l.payoutPaid }));

describe('a payout goes to what the person still lacks', () => {
    // a: p1 = 100 €, p2 = 300 €; the first contract already paid 50.
    const leases = [
        lease({ id: 'l1', properties: [property('p1')], paid: 50 }),
        lease({ id: 'l2', properties: [property('p2', 30)] }),
    ];
    const shares = [share('a', 'p1'), share('a', 'p2')];

    it('in proportion to what each line lacks', () => {
        const s = season(leases, shares, [{ ownerId: 'a', eur: 70, kg: 0 }]);
        expect(paidOn(s, 'a')).toEqual([
            { at: 'p1', contract: 50, payout: 10 },
            { at: 'p2', contract: 0, payout: 60 },
        ]);
    });

    it('exactly what is due leaves nothing due', () => {
        const s = season(leases, shares, [{ ownerId: 'a', eur: 350, kg: 0 }]);
        for (const l of s.lines) expect(l.rent - l.contractPaid - l.payoutPaid).toBeCloseTo(0, 9);
    });

    it('and what is over that is spread by rent', () => {
        const s = season(leases, shares, [
            { ownerId: 'a', eur: 350, kg: 0 },
            { ownerId: 'a', eur: 40, kg: 0 },
        ]);
        expect(paidOn(s, 'a')).toEqual([
            { at: 'p1', contract: 50, payout: 60 },
            { at: 'p2', contract: 0, payout: 330 },
        ]);
    });

    it('never settles somebody else’s rent', () => {
        const s = season([lease({ id: 'l1', properties: [property('p1')] })], [share('a', 'p1', 1, 2), share('b', 'p1', 1, 2)], [
            { ownerId: 'a', eur: 50, kg: 0 },
        ]);
        expect(paidOn(s, 'b')).toEqual([{ at: 'p1', contract: 0, payout: 0 }]);
    });
});

describe('units stay apart', () => {
    const leases = [
        lease({ id: 'l1', properties: [property('p1')] }),
        lease({ id: 'l2', unit: RENT_UNIT_KG, rate: 50, properties: [property('p2')] }),
    ];
    const shares = [share('a', 'p1'), share('a', 'p2')];

    it('money settles money and produce settles produce', () => {
        const s = season(leases, shares, [{ ownerId: 'a', eur: 100, kg: 200 }]);
        expect(s.lines.map((l) => l.payoutPaid)).toEqual([100, 200]);
        expect(s.unplaced.size).toBe(0);
    });

    it('a payout in a unit the person has no rent in is kept, not lost', () => {
        const s = season(leases.slice(0, 1), shares.slice(0, 1), [
            { ownerId: 'a', eur: 0, kg: 200 },
            { ownerId: 'gone', eur: 30, kg: 0 },
        ]);
        expect([...s.unplaced]).toEqual([
            ['a', { eur: 0, kg: 200 }],
            ['gone', { eur: 30, kg: 0 }],
        ]);
    });
});

describe('a contract’s own payments', () => {
    it('are not put on the few people entered when the rest of the parcel has nobody', () => {
        const s = season([lease({ id: 'l1', properties: [property('p1')], paid: 100 })], [share('a', 'p1', 1, 4)]);
        expect(s.lines.map((l) => l.contractPaid)).toEqual([25]);
        expect(s.notes).toEqual([
            expect.objectContaining({ reason: 'SHARES_INCOMPLETE', paid: { amount: 75, unit: RENT_UNIT_EUR } }),
        ]);
    });

    it('are shared by rent among everyone on it', () => {
        const s = season(
            [lease({ id: 'l1', properties: [property('p1'), property('p2', 30)], paid: 40 })],
            [share('a', 'p1'), share('b', 'p2')],
        );
        expect(s.lines.map((l) => [l.ownerId, l.contractPaid])).toEqual([
            ['a', 10],
            ['b', 30],
        ]);
    });
});

describe('a payout to somebody since recorded as deceased', () => {
    // d held all of p1 (100 €) and was paid 60 of it; a and b inherit 3/4 and 1/4.
    const leases = [lease({ id: 'l1', properties: [property('p1')] })];
    const heir = (heirId: string, n: number, d: number): HeirRow => ({ deceasedId: 'd', heirId, n, d });
    const people = ['a', 'b', 'd'];

    it('settles the rent that passed to the heirs, and says it was not paid to them', () => {
        const s = season(leases, [share('d', 'p1')], [{ ownerId: 'd', eur: 60, kg: 0 }], people, {
            deceased: ['d'], heirs: [heir('a', 3, 4), heir('b', 1, 4)],
        });
        expect(s.lines.map((l) => [l.ownerId, l.rent, l.payoutPaid, l.paidToDeceased.get('d')])).toEqual([
            ['a', 75, 45, 45],
            ['b', 25, 15, 15],
        ]);
        expect(s.unplaced.size).toBe(0);
    });

    it('does not settle what an heir holds in their own right', () => {
        const two = [lease({ id: 'l1', properties: [property('p1'), property('p2')] })];
        const s = season(two, [share('d', 'p1'), share('a', 'p2')], [{ ownerId: 'd', eur: 100, kg: 0 }], people, {
            deceased: ['d'], heirs: [heir('a', 1, 1)],
        });
        expect(s.lines.map((l) => [l.propertyId, l.payoutPaid])).toEqual([['p1', 100], ['p2', 0]]);
    });

    it('is taken before the heir’s own payout, so the two do not overpay one parcel', () => {
        const s = season(leases, [share('d', 'p1')], [
            { ownerId: 'a', eur: 40, kg: 0 },
            { ownerId: 'd', eur: 60, kg: 0 },
        ], people, { deceased: ['d'], heirs: [heir('a', 1, 1)] });
        expect(s.lines.map((l) => [l.payoutPaid, l.paidToDeceased.get('d')])).toEqual([[100, 60]]);
    });
});

describe('each contract’s rent for the season', () => {
    it('counts the parcels’ own area and rate, held or not', () => {
        const s = season(
            [lease({ id: 'l1', properties: [property('p1', 10, 20), property('p2', 5), property('p3', null)] })],
            [share('a', 'p1', 1, 2)],
        );
        // 10 дка × 20 (own rate) + 5 дка × 10; p3 has no area to count.
        expect(s.leaseRent.get('l1')).toBe(250);
    });
});

describe('what cannot be counted is noted', () => {
    it('once each, with the парцел it is about', () => {
        const s = season(
            [
                lease({ id: 'l1', unit: null, properties: [property('p1')] }),
                lease({ id: 'l2', rate: null, properties: [property('p1')] }),
                lease({ id: 'l3', properties: [property('p1', null), property('p2'), property('p3')] }),
            ],
            [share('a', 'p1'), share('a', 'p2', 1, 2)],
        );
        expect(s.notes.map((n) => [n.reason, n.leaseId, n.property?.id ?? null])).toEqual([
            ['UNIT_NOT_PER_DCA', 'l1', null],
            ['NO_RATE', 'l2', 'p1'],
            ['NO_AREA', 'l3', 'p1'],
            ['SHARES_INCOMPLETE', 'l3', 'p2'],
            ['SHARES_INCOMPLETE', 'l3', 'p3'],
        ]);
        // Half a парцел on record still counts for the half.
        expect(s.lines.map((l) => [l.propertyId, l.rent])).toEqual([['p2', 50]]);
    });
});

describe('isPaidPerPerson', () => {
    const on = { areaDca: 10, rate: null, hasOwner: true };
    it.each([
        ['an owner, an area and a rate', { unit: RENT_UNIT_EUR, rate: 10, properties: [on] }, true],
        ['the парцел’s own rate only', { unit: RENT_UNIT_KG, rate: null, properties: [{ ...on, rate: 5 }] }, true],
        ['one countable парцел among others', { unit: RENT_UNIT_EUR, rate: 10, properties: [{ ...on, hasOwner: false }, on] }, true],
        ['no парцели', { unit: RENT_UNIT_EUR, rate: 10, properties: [] }, false],
        ['no owner', { unit: RENT_UNIT_EUR, rate: 10, properties: [{ ...on, hasOwner: false }] }, false],
        ['no area', { unit: RENT_UNIT_EUR, rate: 10, properties: [{ ...on, areaDca: null }] }, false],
        ['a rate of zero', { unit: RENT_UNIT_EUR, rate: 0, properties: [on] }, false],
        ['a unit that is not per дка', { unit: null, rate: 10, properties: [on] }, false],
    ])('%s → %s', (_name, input, expected) => {
        expect(isPaidPerPerson(input as Parameters<typeof isPaidPerPerson>[0])).toBe(expected);
    });
});
