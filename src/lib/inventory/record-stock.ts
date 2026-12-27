/**
 * What the store did for a diary record: the answer's shape, shared by the read
 * (`usecases/stock-use-read.ts`), the published API and the screens.
 */

/**
 * The one word for a record of many parcels: the first of these that any of its
 * parcels has. What somebody must put right comes before what is merely so.
 */
export const RECORD_STOCK_STATUSES = [
    'FAILED',
    'UNIT_MISMATCH',
    'NO_STOCK',
    'NO_QUANTITY',
    /** Taken off, and the product's balance is below zero now. */
    'SHORT',
    'DEDUCTED',
    'BEFORE_START',
    'MODULE_OFF',
    'DIARY_OFF',
] as const;
export type RecordStockStatus = (typeof RECORD_STOCK_STATUSES)[number];

interface UnitRef {
    key: string;
    symbol: string;
}

export interface RecordStock {
    status: RecordStockStatus;
    /** Taken off and not given back; null when nothing is. */
    used: { quantity: number; unit: UnitRef } | null;
    lots: Array<{
        lotId: string;
        lotCode: string;
        quantity: number;
        unit: UnitRef;
        /** False: the delivery has no price yet, so the use has no cost yet. */
        priced: boolean;
    }>;
    /** With `SHORT`: how far below zero the product is now, in the unit of `used`. */
    shortBy: number | null;
}

/** What saving a treatment would take, said before it is saved (#4007). */
export interface StockUsePreview {
    status: RecordStockStatus;
    /** The four below are null when nothing would be taken; `status` says why. */
    used: number | null;
    /** On hand over all of the product's lots, now and after. Below zero: it is not enough. */
    before: number | null;
    after: number | null;
    unit: UnitRef | null;
    /** EUR. Null when any part of it has no price: «без цена», never 0. */
    cost: number | null;
    /**
     * Only for a correction (#4010): what the treatment has taken of this product
     * so far, in `unit`. It goes back first, and `before` is the store as it is now.
     */
    earlier: { used: number; cost: number | null } | null;
    /** What goes back and is not replaced: the product that was recorded by mistake. */
    returned: { product: string; quantity: number; unit: UnitRef }[];
}
