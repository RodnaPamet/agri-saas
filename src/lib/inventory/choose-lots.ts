/**
 * Which lots a use of a product comes off.
 *
 * Pure: the caller holds the ledger lock and passes the balances as they stand,
 * including what it already planned in the same transaction.
 *
 * ## The order
 *
 * What was in the store on the day of use, by earliest expiry, then oldest
 * receipt, then oldest row. Only when that runs out, what arrived later: a farm
 * that types last week's delivery after yesterday's spray used that delivery.
 *
 * ## The whole use is always taken
 *
 * The product HAS been used. What the lots cannot cover goes on the last one
 * chosen and drives it below zero, which is the true record and is reported as
 * such. Cutting the use down to the stock would hide the difference. When every
 * lot is empty, the one received last carries it.
 */

export interface LotToUse {
    id: string;
    /** `Unit.key` of the unit the lot is kept in. */
    unitKey: string;
    expiresAt: Date | null;
    receivedAt: Date | null;
    createdAt: Date;
}

export interface LotShare {
    lotId: string;
    /** Above zero, in the lot's own unit. */
    quantity: number;
}

export type LotChoice =
    | { kind: 'TAKEN'; shares: LotShare[] }
    /** The product has no lot at all. */
    | { kind: 'NO_STOCK' }
    /** No lot is kept in a unit the dose converts to. */
    | { kind: 'UNIT_MISMATCH' }
    /** Nothing was used, or too little to count in the lot's unit. */
    | { kind: 'NO_QUANTITY' };

const round4 = (n: number) => Math.round(n * 1e4) / 1e4;

/** A missing date sorts last. */
const byDate = (a: Date | null, b: Date | null) =>
    a === null || b === null ? Number(a === null) - Number(b === null) : a.getTime() - b.getTime();
const byAge = (a: LotToUse, b: LotToUse) =>
    a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1);
const byExpiry = (a: LotToUse, b: LotToUse) =>
    byDate(a.expiresAt, b.expiresAt) || byDate(a.receivedAt, b.receivedAt) || byAge(a, b);
/** Oldest first: when it came, then when it was written down. */
export const byArrival = (a: LotToUse, b: LotToUse) =>
    (a.receivedAt ?? a.createdAt).getTime() - (b.receivedAt ?? b.createdAt).getTime() || byAge(a, b);

export function chooseLots(input: {
    lots: readonly LotToUse[];
    /** On hand per lot, in its own unit. */
    onHand: ReadonlyMap<string, number>;
    /** The day of use, and how to read a receipt as a day: `YYYY-MM-DD`. */
    day: string;
    dayOf: (date: Date) => string;
    /** The whole use in a lot's unit, or null when it cannot be expressed in it. */
    amountIn: (unitKey: string) => number | null;
}): LotChoice {
    const { lots, onHand, day, dayOf, amountIn } = input;
    if (lots.length === 0) return { kind: 'NO_STOCK' };

    const usable = lots.filter((l) => amountIn(l.unitKey) !== null);
    if (usable.length === 0) return { kind: 'UNIT_MISMATCH' };
    const amount = (lot: LotToUse) => amountIn(lot.unitKey)!;
    if (!usable.some((l) => amount(l) > 0)) return { kind: 'NO_QUANTITY' };

    const there = usable.filter((l) => l.receivedAt === null || dayOf(l.receivedAt) <= day);
    const later = usable.filter((l) => !there.includes(l));
    const ordered = [...there.sort(byExpiry), ...later.sort(byExpiry)].filter((l) => (onHand.get(l.id) ?? 0) > 0);

    const shares: LotShare[] = [];
    // What is still to be taken, in the unit of the lot last looked at.
    let left: { quantity: number; lot: LotToUse } | null = null;
    const leftIn = (lot: LotToUse): number => {
        if (!left) return amount(lot);
        if (left.lot.unitKey === lot.unitKey) return left.quantity;
        return round4((left.quantity / amount(left.lot)) * amount(lot));
    };
    for (const lot of ordered) {
        const needed = leftIn(lot);
        if (!(needed > 0)) break;
        const quantity = round4(Math.min(needed, onHand.get(lot.id)!));
        if (quantity > 0) shares.push({ lotId: lot.id, quantity });
        left = { quantity: round4(needed - quantity), lot };
    }

    if (shares.length === 0) {
        const carrier = [...(there.length > 0 ? there : later)].sort(byArrival).at(-1)!;
        const quantity = amount(carrier);
        return quantity > 0 ? { kind: 'TAKEN', shares: [{ lotId: carrier.id, quantity }] } : { kind: 'NO_QUANTITY' };
    }
    if (left && left.quantity > 0) {
        const last = shares[shares.length - 1];
        last.quantity = round4(last.quantity + left.quantity);
    }
    return { kind: 'TAKEN', shares };
}
