import { z } from 'zod';

/** `GET /journal/register-check`: a product of the farm by id, or one being typed by name and number. */
export const RegisterCheckQuerySchema = z
    .object({
        itemId: z.string().min(1).max(64).optional(),
        product: z.string().trim().min(1).max(200).optional(),
        number: z.string().trim().min(1).max(60).optional(),
        crop: z.string().trim().min(1).max(100).optional(),
        dose: z.coerce.number().finite().positive().max(1_000_000).optional(),
        /** `Unit.key` of the dose. */
        unit: z.string().min(1).max(40).optional(),
        periodDays: z.coerce.number().int().min(0).max(365).optional(),
    })
    .strict()
    .refine(({ itemId, product }) => (itemId === undefined) !== (product === undefined), 'Send itemId or product');
