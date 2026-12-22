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
});
