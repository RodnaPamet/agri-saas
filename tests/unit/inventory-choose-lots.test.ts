/**
 * Which lots a use comes off (`src/lib/inventory/choose-lots.ts`).
 *
 * The property at the end is the one that matters for the ledger: whatever the
 * lots look like, the whole use is taken, and no lot goes below zero while
 * another one still has stock.
 */
import fc from 'fast-check';
import { chooseLots, type LotToUse } from '@/lib/inventory/choose-lots';

const at = (day: string) => new Date(`${day}T09:00:00Z`);
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const DAY = '2026-04-10';

const lot = (id: string, over: Partial<LotToUse> = {}): LotToUse => ({
    id,
    unitKey: 'l',
    expiresAt: null,
    receivedAt: at('2026-01-01'),
    createdAt: at('2026-01-01'),
    ...over,
});

const choose = (
    lots: LotToUse[],
    onHand: Record<string, number>,
    amount: number | ((unitKey: string) => number | null),
) =>
    chooseLots({
        lots,
        onHand: new Map(Object.entries(onHand)),
        day: DAY,
        dayOf,
        amountIn: typeof amount === 'number' ? () => amount : amount,
    });

const taken = (...shares: Array<[string, number]>) => ({
    kind: 'TAKEN',
    shares: shares.map(([lotId, quantity]) => ({ lotId, quantity })),
});

describe('chooseLots — the order', () => {
    it('takes the lot that expires first', () => {
        const lots = [lot('late', { expiresAt: at('2027-01-01') }), lot('soon', { expiresAt: at('2026-06-01') })];
        expect(choose(lots, { late: 50, soon: 50 }, 20)).toEqual(taken(['soon', 20]));
    });

    it('takes a lot without an expiry date after one that has it', () => {
        const lots = [lot('none'), lot('dated', { expiresAt: at('2028-01-01') })];
        expect(choose(lots, { none: 50, dated: 50 }, 20)).toEqual(taken(['dated', 20]));
    });

    it('takes the oldest receipt when the expiry is the same', () => {
        const lots = [lot('new', { receivedAt: at('2026-03-01') }), lot('old', { receivedAt: at('2026-02-01') })];
        expect(choose(lots, { new: 50, old: 50 }, 20)).toEqual(taken(['old', 20]));
    });

    it('takes what was there on the day before what arrived later, whatever its expiry', () => {
        const lots = [
            lot('arrived-after', { receivedAt: at('2026-04-12'), expiresAt: at('2026-05-01') }),
            lot('was-there', { expiresAt: at('2027-05-01') }),
        ];
        expect(choose(lots, { 'arrived-after': 50, 'was-there': 50 }, 20)).toEqual(taken(['was-there', 20]));
    });

    it('counts a delivery on the day of use as there', () => {
        const lots = [lot('same-day', { receivedAt: at(DAY), expiresAt: at('2026-05-01') }), lot('older')];
        expect(choose(lots, { 'same-day': 50, older: 50 }, 20)).toEqual(taken(['same-day', 20]));
    });

    it('uses a later delivery when nothing else has stock', () => {
        const lots = [lot('empty'), lot('arrived-after', { receivedAt: at('2026-04-12') })];
        expect(choose(lots, { empty: 0, 'arrived-after': 50 }, 20)).toEqual(taken(['arrived-after', 20]));
    });
});

describe('chooseLots — more than one lot, or not enough', () => {
    const two = [lot('a', { receivedAt: at('2026-01-01') }), lot('b', { receivedAt: at('2026-02-01') })];

    it('goes on to the next lot when the first runs out', () => {
        expect(choose(two, { a: 15, b: 50 }, 20)).toEqual(taken(['a', 15], ['b', 5]));
    });

    it('puts what is missing on the last lot it took from', () => {
        expect(choose(two, { a: 15, b: 10 }, 40)).toEqual(taken(['a', 15], ['b', 25]));
    });

    it('puts the whole use on the last delivery when every lot is empty', () => {
        expect(choose(two, { a: 0, b: 0 }, 20)).toEqual(taken(['b', 20]));
        expect(choose(two, { a: -5, b: -5 }, 20)).toEqual(taken(['b', 20]));
    });

    it('converts what is left when the next lot is kept in another unit', () => {
        const lots = [two[0], lot('b', { unitKey: 'ml', receivedAt: at('2026-02-01') })];
        const amountIn = (key: string) => (key === 'l' ? 20 : 20_000);
        expect(choose(lots, { a: 15, b: 9_000 }, amountIn)).toEqual(taken(['a', 15], ['b', 5_000]));
    });
});

describe('chooseLots — nothing to take', () => {
    it('says the product has no lot', () => {
        expect(choose([], {}, 20)).toEqual({ kind: 'NO_STOCK' });
    });

    it('says no lot can hold the dose', () => {
        expect(choose([lot('a', { unitKey: 'kg' })], { a: 50 }, () => null)).toEqual({ kind: 'UNIT_MISMATCH' });
    });

    it('leaves out only the lot whose unit cannot hold the dose', () => {
        const lots = [lot('kg', { unitKey: 'kg' }), lot('l', { receivedAt: at('2026-02-01') })];
        expect(choose(lots, { kg: 50, l: 50 }, (k) => (k === 'l' ? 20 : null))).toEqual(taken(['l', 20]));
    });

    it('says there is no quantity', () => {
        expect(choose([lot('a')], { a: 50 }, 0)).toEqual({ kind: 'NO_QUANTITY' });
    });
});

describe('chooseLots — for any store', () => {
    const quantity = fc.integer({ min: 0, max: 500_000 }).map((n) => n / 1e3);
    const store = fc.array(
        fc.record({ onHand: quantity, received: fc.integer({ min: 1, max: 28 }), expires: fc.option(fc.integer({ min: 1, max: 28 })) }),
        { minLength: 1, maxLength: 8 },
    );

    it('takes the whole use, once per lot, and overdraws only an otherwise empty store', () => {
        fc.assert(
            fc.property(store, quantity.filter((q) => q > 0), (rows, amount) => {
                const pad = (n: number) => String(n).padStart(2, '0');
                const lots = rows.map((r, i) =>
                    lot(`lot-${i}`, {
                        receivedAt: at(`2026-04-${pad(r.received)}`),
                        expiresAt: r.expires === null ? null : at(`2027-01-${pad(r.expires)}`),
                    }),
                );
                const onHand = Object.fromEntries(rows.map((r, i) => [`lot-${i}`, r.onHand]));
                const choice = choose(lots, onHand, amount);
                if (choice.kind !== 'TAKEN') throw new Error(choice.kind);

                const total = choice.shares.reduce((sum, s) => sum + s.quantity, 0);
                expect(total).toBeCloseTo(amount, 3);
                expect(new Set(choice.shares.map((s) => s.lotId)).size).toBe(choice.shares.length);

                const after = { ...onHand };
                for (const s of choice.shares) after[s.lotId] -= s.quantity;
                if (Object.values(after).some((q) => q < -1e-3)) {
                    expect(Object.values(after).every((q) => q < 1e-3)).toBe(true);
                }
            }),
        );
    });
});
