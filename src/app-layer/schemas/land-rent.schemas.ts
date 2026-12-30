import { z } from 'zod';
import { ART70_CHOICES } from '@/lib/arenda/art70';
import { requestTimestamp } from '@/lib/schemas/timestamp';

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

const amount = z.number().min(0).max(100_000_000);

/**
 * Rent handed to one person (owner, 2026-12-22). `amountEur` is rent in money
 * and `amountKg` produce handed over. `convertedKg` is produce paid in money
 * instead: the kg are stated and the SERVER prices them at the season's price
 * per tonne, so no sum in EUR for them is accepted. `pricePerTonneEur` is the
 * price the payer saw: the money was counted out at it, so a price changed
 * since is refused, not applied. Kg to a tenth, as shown: finer than that
 * could never bring what is due to nothing.
 */
export const RentPayoutSchema = z
    .object({
        ownerId: z.string().min(1).max(64),
        seasonYear: RentSeasonYearSchema,
        amountEur: amount.multipleOf(0.01).default(0),
        amountKg: amount.multipleOf(0.1).default(0),
        convertedKg: amount.multipleOf(0.1).default(0),
        /** The season's price as shown when `convertedKg` was agreed; required with it. */
        pricePerTonneEur: z.number().positive().max(100_000).nullish(),
        /** How the money was paid; required when any was. */
        method: z.enum(['CASH', 'BANK']).nullish(),
        paidAt: requestTimestamp().max(40),
        /** Who took it, when that was not the owner. */
        receivedBy: z.string().max(200).nullish(),
        note: z.string().max(1000).nullish(),
    })
    .strict()
    .refine((v) => v.amountEur + v.amountKg + v.convertedKg > 0, { message: 'Nothing was paid.', path: ['amountEur'] })
    .refine((v) => v.method != null || v.amountEur + v.convertedKg === 0, {
        message: 'Say how the money was paid.',
        path: ['method'],
    })
    .refine((v) => v.convertedKg === 0 || v.pricePerTonneEur != null, {
        message: 'Say at what price the produce was paid.',
        path: ['pricePerTonneEur'],
    });

export type RentPayoutInput = z.infer<typeof RentPayoutSchema>;

/**
 * One «Заявление по чл. 70» for one землище (#3636). `choices` names every
 * парцел the page showed for it: whether to take part is the farmer's to say,
 * so one left unsaid is refused, never assumed.
 */
export const Art70DocumentSchema = z
    .object({
        /** The farming year that begins on 1 October of this year. */
        farmingYear: RentSeasonYearSchema,
        ekatte: z.string().regex(/^\d{5}$/),
        choices: z.array(z.object({ propertyId: z.string().min(1).max(64), choice: z.enum(ART70_CHOICES) })).min(1).max(5_000),
    })
    .strict();

export type Art70DocumentInput = z.infer<typeof Art70DocumentSchema>;

/** «Подадох го» (#4098): the same choices, and the day they were handed in. */
export const Art70FilingSchema = Art70DocumentSchema.extend({
    filedOn: z.iso.date(),
}).strict();

export type Art70FilingInput = z.infer<typeof Art70FilingSchema>;
