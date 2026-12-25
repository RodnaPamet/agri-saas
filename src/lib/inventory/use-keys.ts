/**
 * The dedup keys of a product's use on the stock ledger. Shared by the writer
 * (`usecases/stock-consumption.ts`) and the reads that net a use with its
 * reversal (`InventoryRepository`).
 */

/** `spray:<line>` for a line's first movement, `spray:<line>:<n>` for each later one. */
export const useKey = (lineId: string, earlier: number) =>
    earlier === 0 ? `spray:${lineId}` : `spray:${lineId}:${earlier}`;

/** `spray-rev:<movement>`: that use was given back. */
export const USE_REVERSAL_PREFIX = 'spray-rev:';

/** `harvest-rev:<movement>`: that harvest was taken back out of the store. */
export const HARVEST_REVERSAL_PREFIX = 'harvest-rev:';

/** `withdraw:<lot>`: what was left of a harvest was written off when it was withdrawn. */
export const withdrawalKey = (lotId: string) => `withdraw:${lotId}`;
