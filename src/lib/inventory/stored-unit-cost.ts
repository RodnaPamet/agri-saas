import { Prisma } from '@prisma/client';
import { codedBadRequest } from '@/lib/errors/types';
import { MAX_UNIT_COST } from '@/lib/schemas/column-limits';

/** More than one part in a hundred went missing in the rounding. */
export function lostInRounding(exact: Prisma.Decimal, rounded: Prisma.Decimal): boolean {
    return exact.minus(rounded).abs().gt(exact.abs().times(0.01));
}

/**
 * A lot's price as the column keeps it, `Decimal(14,4)` — rounded HERE, so that
 * what is answered and audited is what is stored.
 *
 * Refused rather than rounded when the four decimals would make it another
 * price: 0.05 €/kg is 0.00005 €/g and would be kept as twice that, 0.00004 as
 * nothing at all, and everything drawn from the lot is valued by this number.
 */
export function storedUnitCost(price: Prisma.Decimal | number): number {
    const exact = new Prisma.Decimal(price);
    const stored = exact.toDecimalPlaces(4);
    if (lostInRounding(exact, stored) || stored.gt(MAX_UNIT_COST)) {
        throw codedBadRequest(
            'DELIVERY_COST_OUT_OF_RANGE',
            'That price is too small or too large for the unit the product is kept in.',
        );
    }
    return stored.toNumber();
}
