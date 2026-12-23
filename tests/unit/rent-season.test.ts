/**
 * The season's rent arithmetic (#3636): where a contract's payments and a
 * person's payouts land. No database: the rows are built here.
 */
import { computeRentSeason, isPaidPerPerson, kg, money, round, type SeasonLease, type SeasonPayout } from '@/lib/arenda/rent-season';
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

    it('the part whose heir is not entered keeps its share of the payout', () => {
        const s = season(leases, [share('d', 'p1')], [{ ownerId: 'd', eur: 100, kg: 0 }], people, {
            deceased: ['d'], heirs: [heir('a', 1, 2)],
        });
        expect(s.lines.map((l) => [l.ownerId, l.rent, l.payoutPaid])).toEqual([['a', 50, 50]]);
        expect(s.unplaced.get('d')).toEqual({ eur: 50, kg: 0 });
    });
});

/** Rent, paid and due per person, as the page rounds them. */
const figures = (s: ReturnType<typeof season>, at?: string) => {
    const out: Record<string, { rent: number; paid: number; due: number }> = {};
    for (const id of new Set(s.lines.map((l) => l.ownerId))) {
        const own = s.lines.filter((l) => l.ownerId === id && (!at || l.propertyId === at));
        const rent = money(own.reduce((sum, l) => sum + l.rent, 0));
        const paid = money(own.reduce((sum, l) => sum + l.contractPaid + l.payoutPaid, 0));
        out[id] = { rent, paid, due: money(rent - paid) };
    }
    return out;
};
const inherits = (deceasedId: string, heirId: string, n: number, d: number): HeirRow => ({ deceasedId, heirId, n, d });
/** The same payouts whichever was recorded first. */
const bothWays = (payouts: SeasonPayout[]) => [payouts, [...payouts].reverse()];

describe('payouts to several people since recorded as deceased', () => {
    const one = (areaDca: number) => [lease({ id: 'l1', properties: [property('p1', areaDca)] })];

    it('each settles only what came through them, when two parents share a parcel', () => {
        const shares = [share('f', 'p1', 1, 3), share('m', 'p1', 1, 3), share('c1', 'p1', 1, 3)];
        const heirs = ['f', 'm'].flatMap((p) => ['c1', 'c2'].map((c) => inherits(p, c, 1, 2)));
        for (const payouts of bothWays([{ ownerId: 'f', eur: 100, kg: 0 }, { ownerId: 'm', eur: 100, kg: 0 }])) {
            const s = season(one(30), shares, payouts, ['f', 'm', 'c1', 'c2'], { deceased: ['f', 'm'], heirs });
            // c1 holds a third by deed, and nobody has been paid for that.
            expect(figures(s)).toEqual({ c1: { rent: 200, paid: 100, due: 100 }, c2: { rent: 100, paid: 100, due: 0 } });
        }
    });

    it('two parents with different heirs', () => {
        const shares = [share('f', 'p1', 1, 2), share('m', 'p1', 1, 2)];
        const heirs = [
            inherits('f', 'c1', 1, 2), inherits('f', 'c2', 1, 2),
            inherits('m', 'c1', 1, 3), inherits('m', 'c2', 1, 3), inherits('m', 'c3', 1, 3),
        ];
        for (const payouts of bothWays([{ ownerId: 'f', eur: 300, kg: 0 }, { ownerId: 'm', eur: 300, kg: 0 }])) {
            const s = season(one(60), shares, payouts, ['f', 'm', 'c1', 'c2', 'c3'], { deceased: ['f', 'm'], heirs });
            expect(Object.values(figures(s)).map((x) => x.due)).toEqual([0, 0, 0]);
        }
    });

    it('one inheriting from the other', () => {
        const shares = [share('f', 'p1', 1, 2), share('b', 'p1', 1, 2)];
        const heirs = [inherits('f', 'b', 1, 2), inherits('f', 'c', 1, 2), inherits('b', 'g', 1, 1)];
        for (const payouts of bothWays([{ ownerId: 'f', eur: 300, kg: 0 }, { ownerId: 'b', eur: 300, kg: 0 }])) {
            const s = season(one(60), shares, payouts, ['f', 'b', 'c', 'g'], { deceased: ['f', 'b'], heirs });
            expect(figures(s)).toEqual({ g: { rent: 450, paid: 450, due: 0 }, c: { rent: 150, paid: 150, due: 0 } });
            const g = s.lines.find((l) => l.ownerId === 'g')!;
            expect(Object.fromEntries(g.paidToDeceased)).toEqual({ f: 150, b: 300 });
            expect(s.unplaced.size).toBe(0);
        }
    });
});

describe('a rent paid to the last cent shown is paid', () => {
    const at45 = (...areas: number[]) => [lease({ id: 'l1', rate: 45, properties: areas.map((a, i) => property(`p${i + 1}`, a)) })];

    it('on each parcel too, once the page is narrowed to one', () => {
        const s = season(at45(3.037, 5.066), [share('a', 'p1', 1, 3), share('a', 'p2', 1, 3)], [{ ownerId: 'a', eur: 121.55, kg: 0 }]);
        expect(figures(s).a).toEqual({ rent: 121.55, paid: 121.55, due: 0 });
        expect(figures(s, 'p1').a.due).toBe(0);
        expect(figures(s, 'p2').a.due).toBe(0);
    });

    it('for the heirs of whoever was paid, whole or in part entered', () => {
        const rent = money(3.001 * 45);
        for (const [n, heirIds] of [[3, ['a', 'b', 'c']], [2, ['a']], [7, ['a', 'b']]] as const) {
            const s = season(at45(3.001), [share('d', 'p1')], [{ ownerId: 'd', eur: rent, kg: 0 }], ['a', 'b', 'c', 'd'], {
                deceased: ['d'], heirs: heirIds.map((id) => inherits('d', id, 1, n)),
            });
            expect(Object.values(figures(s)).map((x) => x.due)).toEqual(heirIds.map(() => 0));
        }
    });

    it('when the contract was paid before rent was paid per person', () => {
        const [l] = at45(3.001);
        const s = season([{ ...l, paid: money(3.001 * 45) }], ['a', 'b', 'c'].map((id) => share(id, 'p1', 1, 3)), [], ['a', 'b', 'c']);
        expect(Object.values(figures(s)).map((x) => x.due)).toEqual([0, 0, 0]);
    });

    it('but a cent short is a cent due', () => {
        const s = season(at45(3), [share('a', 'p1')], [{ ownerId: 'a', eur: 134.99, kg: 0 }]);
        expect(figures(s).a).toEqual({ rent: 135, paid: 134.99, due: 0.01 });
    });

    it('two people paid in full leave no cent due once one inherits from the other', () => {
        // 24,294 дка at 45: 2/5 is 437,292 each, paid as 437,29. A quarter of
        // the other's makes 546,615, shown as 546,62; what was paid, 546,61.
        const s = season(
            [lease({ id: 'l1', rate: 45, properties: [property('p1', 24.294)] })],
            [share('dead', 'p1', 2, 5), share('a', 'p1', 2, 5), share('b', 'p1', 1, 5)],
            [{ ownerId: 'dead', eur: 437.29, kg: 0 }, { ownerId: 'a', eur: 437.29, kg: 0 }],
            ['dead', 'a', 'b'],
            {
                deceased: ['dead'],
                heirs: [{ deceasedId: 'dead', heirId: 'a', n: 1, d: 4 }, { deceasedId: 'dead', heirId: 'b', n: 3, d: 4 }],
            },
        );
        const line = s.lines.find((l) => l.ownerId === 'a')!;
        expect(money(line.rent)).toBe(546.62);
        expect(money(line.payoutPaid)).toBe(546.62);
    });

    it('a cent less than the rent is a cent due', () => {
        const s = season(
            [lease({ id: 'l1', properties: [property('p1')] })],
            [share('a', 'p1')],
            [{ ownerId: 'a', eur: 99.99, kg: 0 }],
        );
        expect(s.lines[0].payoutPaid).toBeCloseTo(99.99, 6);
    });

    it('half a cent rounds one way, whichever sum it came from', () => {
        // The first is stored a hair under the half.
        expect(1.005 * 100).toBeLessThan(100.5);
        expect(money(1.005)).toBe(1.01);
        expect(money(0.335 + 0.67)).toBe(1.01);
        expect(kg(-0.01)).toBe(0);
        expect(Object.is(round(-0.001, 2), 0)).toBe(true);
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

it('refuses a season whose contracts repeat one имот past counting', () => {
    // The register is small; the contracts that name it are not.
    const heirs: HeirRow[] = Array.from({ length: 200 }, (_, i) => ({ deceasedId: 'a', heirId: `h${i}`, n: 1, d: 200 }));
    const people = ['a', ...heirs.map((h) => h.heirId)];
    const contracts = (count: number) => Array.from({ length: count }, (_, i) => lease({ id: `l${i}`, properties: [property('p1')] }));
    const read = (count: number) => season(contracts(count), [share('a', 'p1')], [], people, { deceased: ['a'], heirs });
    expect(read(10).lines).toHaveLength(2_000);
    expect(() => read(1_600)).toThrow(expect.objectContaining({ code: 'INHERITANCE_TOO_COMPLEX' }));
});
