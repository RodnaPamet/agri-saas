import { z } from 'zod';

import { requestTimestamp } from '@/lib/schemas/timestamp';

/**
 * The «Аренда» owners and heirs register (#3636). No ЕГН field, by design
 * (owner 2026-10-24 and 2026-12-20): a person is a name, an address and an
 * optional phone.
 */
export const LandOwnerSchema = z.object({
    fullName: z.string().min(1).max(200),
    address: z.string().max(300).nullable().optional(),
    phone: z.string().max(40).nullable().optional(),
    notes: z.string().max(1000).nullable().optional(),
    /** A day or an instant; null clears it (the owner is alive). */
    deceasedAt: requestTimestamp().max(40).nullable().optional(),
});

/** A fraction as a deed writes it. Bounded so the arithmetic stays exact. */
const Fraction = {
    numerator: z.number().int().min(1).max(100_000),
    denominator: z.number().int().min(1).max(100_000),
};

export const LandOwnerSharesSchema = z.object({
    /** The owner's whole list: what is sent replaces what was there. */
    shares: z
        .array(z.object({ propertyId: z.string().min(1).max(64), ...Fraction }))
        .max(500),
});

export const LandOwnerHeirsSchema = z.object({
    /** The heirs' whole list for this deceased owner; it replaces the old one. */
    heirs: z.array(z.object({ heirId: z.string().min(1).max(64), ...Fraction })).max(50),
});

export type LandOwnerInput = z.infer<typeof LandOwnerSchema>;
export type LandOwnerSharesInput = z.infer<typeof LandOwnerSharesSchema>;
export type LandOwnerHeirsInput = z.infer<typeof LandOwnerHeirsSchema>;
