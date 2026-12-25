/** What a count changes, lot by lot. */
import fc from 'fast-check';
import { changesForCount } from '@/lib/inventory/count-lots';
import { convert } from '@/lib/units/unit-conversion';

const day = '2026-05-10';
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const at = (d: string) => new Date(`${d}T08:00:00Z`);

const lot = (id: string, over: { unitKey?: string; receivedAt?: Date | null; expiresAt?: Date | null } = {}) => ({
    id,
    unitKey: over.unitKey ?? 'l',
    receivedAt: over.receivedAt === undefined ? at('2026-01-01') : over.receivedAt,
    expiresAt: over.expiresAt ?? null,
    createdAt: at('2026-01-01'),
});

const count = (lots: ReturnType<typeof lot>[], onHand: Record<string, number>, counted: number) =>
    changesForCount({
        lots,
        onHand: new Map(Object.entries(onHand)),
        counted,
        toLotUnit: (n, key) => (key === 'l' ? n : convert(n, 'l', key)),
        day,
        dayOf,
    });

describe('changesForCount', () => {
    it('changes nothing when the count agrees', () => {
        expect(count([lot('a'), lot('b')], { a: 10, b: 5 }, 15)).toEqual([]);
    });

    it('takes what is missing off the lot a use would take first', () => {
        const lots = [lot('later', { expiresAt: at('2027-01-01') }), lot('sooner', { expiresAt: at('2026-08-01') })];
        expect(count(lots, { later: 10, sooner: 4 }, 8)).toEqual([
            { lotId: 'later', delta: -2 },
            { lotId: 'sooner', delta: -4 },
        ]);
    });

    it('puts what is extra on the lot that arrived last', () => {
        const lots = [lot('new', { receivedAt: at('2026-04-01') }), lot('old', { receivedAt: at('2026-02-01') })];
        expect(count(lots, { new: 3, old: 3 }, 10)).toEqual([{ lotId: 'new', delta: 4 }]);
    });

    it('empties every lot at zero, also one below zero', () => {
        expect(count([lot('a'), lot('b')], { a: 7, b: -2 }, 0)).toEqual([
            { lotId: 'a', delta: -7 },
            { lotId: 'b', delta: 2 },
        ]);
    });

    it('counts a lot in millilitres in litres', () => {
        expect(count([lot('a', { unitKey: 'ml' })], { a: 5000 }, 4)).toEqual([{ lotId: 'a', delta: -1000 }]);
    });

    it('has nothing to change without a lot', () => {
        expect(count([], {}, 4)).toEqual([]);
    });

    it('always ends at what was counted, with no lot below zero', () => {
        const arbLot = fc.record({
            ml: fc.boolean(),
            onHand: fc.integer({ min: -50_000, max: 200_000 }).map((n) => n / 1000),
            received: fc.option(fc.integer({ min: 0, max: 200 }), { nil: null }),
            expires: fc.option(fc.integer({ min: -100, max: 400 }), { nil: null }),
        });
        const on = (offset: number | null) => (offset === null ? null : new Date(at('2026-01-01').getTime() + offset * 86_400_000));
        fc.assert(
            fc.property(fc.array(arbLot, { minLength: 1, maxLength: 5 }), fc.integer({ min: 0, max: 400_000 }), (raw, thousandths) => {
                const lots = raw.map((r, i) =>
                    lot(`l${i}`, { unitKey: r.ml ? 'ml' : 'l', receivedAt: on(r.received), expiresAt: on(r.expires) }));
                const onHand = Object.fromEntries(raw.map((r, i) => [`l${i}`, r.ml ? r.onHand * 1000 : r.onHand]));
                for (const c of count(lots, onHand, thousandths / 1000)) onHand[c.lotId] += c.delta;
                const total = lots.reduce((sum, l) => sum + onHand[l.id] / (l.unitKey === 'ml' ? 1000 : 1), 0);
                expect(total).toBeCloseTo(thousandths / 1000, 3);
                expect(Math.min(...Object.values(onHand))).toBeGreaterThanOrEqual(-1e-9);
            }),
        );
    });
});
