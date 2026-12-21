import { z } from 'zod';

/**
 * A cadastral имот on the «Аренда» register (#3636; owner, 2026-12-21). The
 * КИ number is checked and normalised in the usecase, which owns that rule.
 */
export const LandPropertySchema = z.object({
    cadastralId: z.string().min(1).max(40),
    /** In decares, as a deed states it. */
    areaDca: z.number().positive().max(1_000_000).nullable().optional(),
    locality: z.string().max(120).nullable().optional(),
    landCategory: z.string().max(40).nullable().optional(),
    /** One of the farm's fields it lies in, or null. */
    parcelId: z.string().min(1).max(64).nullable().optional(),
});

export const LandPropertyUpdateSchema = LandPropertySchema.partial();

/** A lease contract's имоти: the whole list, replacing what was there. */
export const LeasePropertiesSchema = z.object({
    propertyIds: z.array(z.string().min(1).max(64)).max(500),
    /**
     * An имот's own rent per дка, in the contract's unit, where it differs
     * from the contract's (#3636). Absent: every listed имот keeps the rate it
     * had. Present: the list is the whole set of overrides, and an имот not in
     * it reads the contract's rate.
     */
    rates: z
        .array(z.object({ propertyId: z.string().min(1).max(64), rentAmount: z.number().nonnegative().max(1_000_000) }))
        .max(500)
        .optional(),
});

export type LandPropertyInput = z.infer<typeof LandPropertySchema>;
export type LandPropertyUpdateInput = z.infer<typeof LandPropertyUpdateSchema>;
export type LeasePropertiesInput = z.infer<typeof LeasePropertiesSchema>;
