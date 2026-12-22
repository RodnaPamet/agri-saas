/**
 * The largest whole number a DECIMAL column holds, for the columns more than
 * one schema file writes. A larger value is a 400 that names the field instead
 * of a database overflow and a 500.
 */

/** Stock quantities, `Decimal(16, 4)`: a lot, a movement, a harvest. */
export const MAX_STOCK_QUANTITY = 999_999_999_999;

/** A cost per unit or per decare, `Decimal(14, 4)`. */
export const MAX_UNIT_COST = 9_999_999_999;

/** Money, `Decimal(14, 2)`. */
export const MAX_MONEY = 999_999_999_999;

/** A machine's price or a repair's cost, `Decimal(12, 2)`. */
export const MAX_ASSET_MONEY = 9_999_999_999;

/** Engine hours or odometer, `Decimal(12, 1)`. */
export const MAX_METER = 99_999_999_999;

/** A journal quantity line, `Decimal(18, 6)`. */
export const MAX_JOURNAL_QUANTITY = 999_999_999_999;
