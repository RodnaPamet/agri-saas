/**
 * What the lots of one product must change by, so that together they hold what
 * the farmer counted.
 *
 * Pure: the caller holds the ledger lock and passes the balances as they stand.
 *
 * People count a product, not a lot. So a lot below zero is first brought to
 * zero, for nothing on a shelf is negative. Then what is missing comes off the
 * lots in the order a use would take it, and what is extra goes on the lot that
 * arrived last.
 */
import { byArrival, chooseLots, type LotToUse } from './choose-lots';

export interface LotChange {
    lotId: string;
    /** Signed, in the lot's own unit; never zero. */
    delta: number;
}

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

export function changesForCount(input: {
    /** Only lots whose unit converts to the product's. */
    lots: readonly LotToUse[];
    /** Per lot, in its own unit. */
    onHand: ReadonlyMap<string, number>;
    /** What was counted, in the product's unit. */
    counted: number;
    /** From the product's unit to a lot's. */
    toLotUnit: (quantity: number, lotUnitKey: string) => number;
    day: string;
    dayOf: (date: Date) => string;
}): LotChange[] {
    const { lots, onHand, counted, toLotUnit, day, dayOf } = input;
    if (lots.length === 0) return [];

    const balance = new Map(lots.map((l) => [l.id, Math.max(0, onHand.get(l.id) ?? 0)]));
    const inBooks = lots.reduce((sum, l) => sum + balance.get(l.id)! / toLotUnit(1, l.unitKey), 0);
    const missing = round4(inBooks - counted);

    if (missing > 0) {
        const taken = chooseLots({
            lots, onHand: balance, day, dayOf,
            amountIn: (unitKey) => round4(toLotUnit(missing, unitKey)),
        });
        for (const share of taken.kind === 'TAKEN' ? taken.shares : []) {
            balance.set(share.lotId, Math.max(0, round4(balance.get(share.lotId)! - share.quantity)));
        }
    } else if (missing < 0) {
        const last = [...lots].sort(byArrival).at(-1)!;
        balance.set(last.id, round4(balance.get(last.id)! + toLotUnit(-missing, last.unitKey)));
    }

    return lots.flatMap((l) => {
        const delta = round4(balance.get(l.id)! - (onHand.get(l.id) ?? 0));
        return delta === 0 ? [] : [{ lotId: l.id, delta }];
    });
}
