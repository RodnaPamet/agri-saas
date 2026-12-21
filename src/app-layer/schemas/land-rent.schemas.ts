import { z } from 'zod';

/**
 * «Рента за година» (#3636; owner, 2026-12-21). The season is a calendar
 * year, as `LeasePayment.seasonYear` is.
 */
export const RentSeasonYearSchema = z.number().int().min(1990).max(2100);

/** The farm's own price per tonne for rent in kind that season, or null to clear it. */
export const RentPriceSchema = z.object({
    seasonYear: RentSeasonYearSchema,
    pricePerTonneEur: z.number().positive().max(100_000).nullable(),
});

export type RentPriceInput = z.infer<typeof RentPriceSchema>;
