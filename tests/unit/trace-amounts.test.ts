/** How much of one lot is in another, over every path (#4038). */
import { sharesAbove, sharesBelow, type AmountLink } from '@/lib/inventory/trace-amounts';
import { shareText } from '@/lib/inventory/trace-contract';

const merge = (parentLotId: string, childLotId: string, quantity: number | null): AmountLink => ({ parentLotId, childLotId, type: 'MERGE', quantity });
const grown = (parentLotId: string, childLotId: string): AmountLink => ({ parentLotId, childLotId, type: 'DERIVATION', quantity: null });
const got = (entries: Record<string, number>) => new Map(Object.entries(entries));

it('shares multiply over two blends and add up over two paths', () => {
    // 30 of A in B (100), 50 of B and 20 of A itself in C (200).
    const links = [merge('A', 'B', 30), merge('X', 'B', 70), merge('B', 'C', 50), merge('A', 'C', 20), merge('Y', 'C', 130)];
    const received = got({ B: 100, C: 200 });
    const below = sharesBelow('A', links.filter((l) => l.parentLotId === 'A' || l.parentLotId === 'B'), received);
    expect(below.get('B')).toEqual({ share: 0.3, overHarvest: false });
    expect(below.get('C')).toEqual({ share: 0.175, overHarvest: false });
    expect(sharesAbove('C', links, received).get('A')).toEqual({ share: 0.175, overHarvest: false });
});

it('a seed is not in the grain: the harvest was grown with it, all of it and once', () => {
    // A seed and a spray blended from the same drum both went on field H's harvest.
    const links = [grown('seed', 'H'), grown('spray', 'H'), merge('drum', 'spray', 5), grown('drum', 'H'), merge('H', 'B', 40), merge('other', 'B', 60)];
    const received = got({ B: 100, spray: 10 });
    const above = sharesAbove('B', links, received);
    expect(above.get('H')).toEqual({ share: 0.4, overHarvest: false });
    expect(above.get('seed')).toEqual({ share: 0.4, overHarvest: true });
    // Over two of the harvest's inputs, and still the one harvest.
    expect(above.get('drum')).toEqual({ share: 0.4, overHarvest: true });
    expect(sharesBelow('seed', [grown('seed', 'H'), merge('H', 'B', 40)], received).get('B')).toEqual({ share: 0.4, overHarvest: true });
});

it('what is not known is not known, and says nothing of the rest', () => {
    const links = [merge('old', 'B', null), merge('new', 'B', 60), merge('B', 'C', 10)];
    const received = got({ B: 100, C: 10 });
    const above = sharesAbove('C', links, received);
    expect(above.get('old')).toEqual({ share: null, overHarvest: false });
    expect(above.get('new')).toEqual({ share: 0.6, overHarvest: false });
    // No receipt: the walk may hold only some of the sources, so their sum is no whole.
    expect(sharesBelow('new', [merge('new', 'B', 60)], new Map()).get('B')).toEqual({ share: null, overHarvest: false });
    // A harvest grown with a blend that is unknown was still grown with it.
    expect(sharesBelow('old', [merge('old', 'B', null), grown('B', 'H')], received).get('H')).toEqual({ share: 1, overHarvest: true });
});

it('more received later makes a share smaller, and a circle is not known', () => {
    expect(sharesBelow('A', [merge('A', 'B', 50)], got({ B: 200 })).get('B')!.share).toBe(0.25);
    const circle = [merge('A', 'B', 1), merge('B', 'A', 1)];
    expect(sharesBelow('A', circle, got({ A: 1, B: 1 })).get('B')).toEqual({ share: null, overHarvest: false });
});

describe('against a sum over every single path, on random graphs', () => {
    const random = (seed: number) => () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };

    it.each(Array.from({ length: 120 }, (_, i) => i + 1))('graph %i', (seed) => {
        const next = random(seed * 7919);
        const links: AmountLink[] = [];
        const received = new Map<string, number>();
        const lots = Array.from({ length: 4 + Math.floor(next() * 7) }, (_, i) => `L${i}`);
        lots.forEach((id, i) => {
            const parents = lots.slice(0, i).filter(() => next() < 0.45);
            if (parents.length === 0) return;
            if (next() < 0.35) return void links.push(...parents.map((p) => grown(p, id)));
            const amounts = parents.map(() => 1 + Math.floor(next() * 50));
            links.push(...parents.map((p, n) => merge(p, id, amounts[n]!)));
            received.set(id, amounts.reduce((a, b) => a + b, 0));
        });
        /** Dye `from` and look into `lot`: a harvest is dyed whole by any dyed input. */
        const dyed = (from: string, lot: string): number => {
            if (from === lot) return 1;
            const into = links.filter((l) => l.childLotId === lot);
            if (into.some((l) => l.type === 'DERIVATION')) return into.some((l) => dyed(from, l.parentLotId) > 0) ? 1 : 0;
            return into.reduce((sum, l) => sum + (dyed(from, l.parentLotId) * l.quantity!) / received.get(lot)!, 0);
        };
        const root = lots[Math.floor(next() * lots.length)]!;
        const walk = (from: 'parentLotId' | 'childLotId', to: 'parentLotId' | 'childLotId') => {
            const seen = new Set([root]);
            for (let grew = true; grew;) {
                grew = false;
                for (const l of links) if (seen.has(l[from]) && !seen.has(l[to])) { seen.add(l[to]); grew = true; }
            }
            return links.filter((l) => seen.has(l[from]));
        };
        for (const [lot, { share }] of sharesBelow(root, walk('parentLotId', 'childLotId'), received)) expect(share).toBeCloseTo(dyed(root, lot), 3);
        for (const [lot, { share }] of sharesAbove(root, walk('childLotId', 'parentLotId'), received)) expect(share).toBeCloseTo(dyed(lot, root), 3);
    });
});

it('is written as a person reads it', () => {
    expect([0.3, 0.1234, 1, 0.0004, null].map((s) => shareText(s, 'en'))).toEqual(['30%', '12.3%', '100%', '< 0.1%', null]);
    expect(shareText(0.1234, 'bg')!.replace(/\s/g, '')).toBe('12,3%');
});
