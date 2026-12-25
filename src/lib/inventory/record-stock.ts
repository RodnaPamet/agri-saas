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
