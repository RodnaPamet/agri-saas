/**
 * Ideal shares read down the inheritance chain (#3636): exact fractions, so
 * three thirds are exactly whole and an heir's part of a deceased owner's
 * share is a product of fractions, never a rounded decimal.
 */
import { formatFraction, holdingsByProperty } from '@/lib/arenda/ideal-shares';

const P = 'property-1';

describe('holdingsByProperty', () => {
    it('keeps deed shares as they are when everybody is alive', () => {
        const r = holdingsByProperty(
            [{ id: 'a', deceased: false }, { id: 'b', deceased: false }],
            [{ ownerId: 'a', propertyId: P, n: 2, d: 3 }, { ownerId: 'b', propertyId: P, n: 1, d: 3 }],
            [],
        ).get(P)!;
        expect(r.holdings.map((h) => [h.ownerId, formatFraction(h.share)])).toEqual([['a', '2/3'], ['b', '1/3']]);
        expect(formatFraction(r.total)).toBe('1/1');
        expect(r.unresolved).toEqual([]);
    });

    it("passes a deceased owner's share to the heirs at their fractions", () => {
        // A held 1/2 and died; three children inherit equally.
        const r = holdingsByProperty(
            [{ id: 'a', deceased: true }, { id: 'b', deceased: false }, { id: 'c1', deceased: false }, { id: 'c2', deceased: false }, { id: 'c3', deceased: false }],
            [{ ownerId: 'a', propertyId: P, n: 1, d: 2 }, { ownerId: 'b', propertyId: P, n: 1, d: 2 }],
            ['c1', 'c2', 'c3'].map((h) => ({ deceasedId: 'a', heirId: h, n: 1, d: 3 })),
        ).get(P)!;
        const byOwner = Object.fromEntries(r.holdings.map((h) => [h.ownerId, formatFraction(h.share)]));
        expect(byOwner).toEqual({ b: '1/2', c1: '1/6', c2: '1/6', c3: '1/6' });
        expect(r.holdings.find((h) => h.ownerId === 'c1')!.via).toEqual(['a']);
        expect(formatFraction(r.total)).toBe('1/1');
    });

    it('goes down more than one generation, and sums a person reached twice', () => {
        // A (1/1) → B 1/2, C 1/2; C died → B 1/1 of C's part. B holds the whole.
        const r = holdingsByProperty(
            [{ id: 'a', deceased: true }, { id: 'b', deceased: false }, { id: 'c', deceased: true }],
            [{ ownerId: 'a', propertyId: P, n: 1, d: 1 }],
            [
                { deceasedId: 'a', heirId: 'b', n: 1, d: 2 },
                { deceasedId: 'a', heirId: 'c', n: 1, d: 2 },
                { deceasedId: 'c', heirId: 'b', n: 1, d: 1 },
            ],
        ).get(P)!;
        expect(r.holdings).toHaveLength(1);
        expect(formatFraction(r.holdings[0].share)).toBe('1/1');
    });

    it('says how much came through each deceased person, and what each passed on', () => {
        // A 1/2 → B 1/1; B died → C 1/3, D 2/3. C also holds 1/2 by deed.
        const r = holdingsByProperty(
            [{ id: 'a', deceased: true }, { id: 'b', deceased: true }, { id: 'c', deceased: false }, { id: 'd', deceased: false }],
            [{ ownerId: 'a', propertyId: P, n: 1, d: 2 }, { ownerId: 'c', propertyId: P, n: 1, d: 2 }],
            [
                { deceasedId: 'a', heirId: 'b', n: 1, d: 1 },
                { deceasedId: 'b', heirId: 'c', n: 1, d: 3 },
                { deceasedId: 'b', heirId: 'd', n: 2, d: 3 },
            ],
        ).get(P)!;
        const read = (m: Map<string, { n: number; d: number }>) => Object.fromEntries([...m].map(([id, f]) => [id, formatFraction(f)]));
        const parts = (h: (typeof r.holdings)[number]) => h.parts.map((p) => `${formatFraction(p.share)} via ${p.via.join()}`).sort();
        expect(r.holdings.map((h) => [h.ownerId, formatFraction(h.share), parts(h)]).sort()).toEqual([
            ['c', '2/3', ['1/2 via ', '1/6 via b,a']],
            ['d', '1/3', ['1/3 via b,a']],
        ]);
        expect(read(r.passedOn)).toEqual({ a: '1/2', b: '1/2' });
    });

    it('names a deceased owner with no heirs recorded, and keeps the share with them', () => {
        const r = holdingsByProperty([{ id: 'a', deceased: true }], [{ ownerId: 'a', propertyId: P, n: 1, d: 4 }], []).get(P)!;
        expect(r.unresolved).toEqual(['a']);
        expect(formatFraction(r.total)).toBe('1/4');
    });

    it('stops on a cycle in the records instead of recursing for ever', () => {
        const r = holdingsByProperty(
            [{ id: 'a', deceased: true }, { id: 'b', deceased: true }],
            [{ ownerId: 'a', propertyId: P, n: 1, d: 1 }],
            [{ deceasedId: 'a', heirId: 'b', n: 1, d: 1 }, { deceasedId: 'b', heirId: 'a', n: 1, d: 1 }],
        ).get(P)!;
        expect(formatFraction(r.total)).toBe('1/1');
    });

    /** `depth` generations of `width` people, each inheriting from everybody above. */
    const everybodyInheritsFromEverybody = (depth: number, width: number, d = width) => {
        const id = (g: number, i: number) => `g${g}-${i}`;
        const owners = [];
        const heirs = [];
        for (let g = 0; g <= depth; g++) {
            for (let i = 0; i < width; i++) {
                owners.push({ id: id(g, i), deceased: g < depth });
                if (g < depth) {
                    for (let j = 0; j < width; j++) heirs.push({ deceasedId: id(g, i), heirId: id(g + 1, j), n: 1, d });
                }
            }
        }
        return { owners, heirs, first: id(0, 0) };
    };

    it('refuses records whose paths multiply past counting, at once', () => {
        // 10^12 paths over 1,200 rows: answering at all is the assertion.
        const { owners, heirs, first } = everybodyInheritsFromEverybody(12, 10);
        expect(() => holdingsByProperty(owners, [{ ownerId: first, propertyId: P, n: 1, d: 1 }], heirs))
            .toThrow(expect.objectContaining({ code: 'INHERITANCE_TOO_COMPLEX' }));
    });

    it('follows every path of a family in which relatives inherit from each other', () => {
        // Four generations of four: 256 paths, far past a real register.
        const { owners, heirs, first } = everybodyInheritsFromEverybody(4, 4);
        const r = holdingsByProperty(owners, [{ ownerId: first, propertyId: P, n: 1, d: 1 }], heirs).get(P)!;
        expect(r.holdings.map((h) => formatFraction(h.share))).toEqual(['1/4', '1/4', '1/4', '1/4']);
        expect(r.holdings[0].parts).toHaveLength(64);
        expect(formatFraction(r.total)).toBe('1/1');
        expect([...r.passedOn].filter(([id]) => id.startsWith('g2-')).map(([, f]) => formatFraction(f))).toEqual(['1/4', '1/4', '1/4', '1/4']);
    });

    it('refuses records past the step ceiling with a code', () => {
        const { owners, heirs } = everybodyInheritsFromEverybody(1, 750);
        expect(() => holdingsByProperty(
            owners,
            owners.slice(0, 750).map((o) => ({ ownerId: o.id, propertyId: P, n: 1, d: 750 })),
            heirs,
        )).toThrow(expect.objectContaining({ code: 'INHERITANCE_TOO_COMPLEX' }));
    });

    it('refuses a line of deaths too long to follow', () => {
        const line = (length: number) => ({
            owners: Array.from({ length }, (_, i) => ({ id: `g${i}`, deceased: i + 1 < length })),
            heirs: Array.from({ length: length - 1 }, (_, i) => ({ deceasedId: `g${i}`, heirId: `g${i + 1}`, n: 1, d: 1 })),
        });
        const read = (length: number) => {
            const { owners, heirs } = line(length);
            return holdingsByProperty(owners, [{ ownerId: 'g0', propertyId: P, n: 1, d: 1 }], heirs);
        };
        expect(read(500).get(P)!.holdings.map((h) => h.ownerId)).toEqual(['g499']);
        expect(() => read(50_000)).toThrow(expect.objectContaining({ code: 'INHERITANCE_TOO_COMPLEX' }));
    });

    it('stays right when an exact fraction no longer fits', () => {
        // Halves of 1/99991, 1/99989, … : the exact denominator passes 2^53.
        const primes = [99991, 99989, 99971, 99961, 99929];
        const owners = [...primes.map((_, i) => ({ id: `d${i}`, deceased: true })), { id: 'last', deceased: false }];
        const heirs = primes.flatMap((p, i) => {
            const next = i + 1 < primes.length ? `d${i + 1}` : 'last';
            return [{ deceasedId: `d${i}`, heirId: next, n: p - 1, d: p }, { deceasedId: `d${i}`, heirId: `x${i}`, n: 1, d: p }];
        });
        const r = holdingsByProperty(owners, [{ ownerId: 'd0', propertyId: P, n: 1, d: 1 }], heirs).get(P)!;
        for (const h of r.holdings) expect(Number.isSafeInteger(h.share.n) && Number.isSafeInteger(h.share.d)).toBe(true);
        const last = r.holdings.find((h) => h.ownerId === 'last')!.share;
        expect(last.n / last.d).toBeCloseTo(primes.reduce((v, p) => (v * (p - 1)) / p, 1), 9);
        expect(formatFraction(r.total)).toBe('1/1');
    });
});
