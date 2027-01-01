/**
 * Inventory lots — the write schemas the routes and the spec share.
 *
 * Lifted out of six route files, for the reason `catalog.schemas.ts`
 * and `planning.schemas.ts` were: the spec must describe the same body the
 * handler validates, and a paths module cannot import a route file without
 * pulling the handler's import graph into the generator.
 *
 * ── one rule here is load-bearing and easy to lose ──
 *
 * `AdjustSchema.delta` REFUSES ZERO. An adjustment of nothing is not a
 * correction, it is a ledger entry that says a human touched the stock and
 * changed nothing — and the ledger is hash-chained and append-only, so it
 * cannot be removed afterwards. The refinement is the guard; keep it.
 */
import { z } from 'zod';

import { MAX_MONEY, MAX_STOCK_QUANTITY, MAX_UNIT_COST } from '@/lib/schemas/column-limits';
import { DAY_KEY_PATTERN } from '@/lib/calendar-day-key';
import { requestTimestamp } from '@/lib/schemas/timestamp';

import { CreateItemSchema } from './catalog.schemas';

export const LotQuerySchema = z
    .object({
        itemId: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
        cursor: z.string().optional(),
    })
    .strip();

export const CreateLotSchema = z
    .object({
        itemId: z.string().min(1),
        lotCode: z.string().min(1).max(120),
        locationId: z.string().nullable().optional(),
        /**
         * Both validated rather than bare `z.string()` (#1558). They reached
         * `inventory.ts:208-209` as
         * `input.expiresAt ? new Date(input.expiresAt) : null` with no
         * `isNaN` check on the path, so `expiresAt: "abcd"` became an
         * `Invalid Date`, Prisma refused it, and the route answered **500**
         * where the contract says 400.
         *
         * `requestTimestamp()` and not `instantTimestamp()`: an expiry or
         * receipt is as plausibly a day as an instant, and the web client
         * sends `expiresAt` as a full instant while sending `receivedAt` not
         * at all — so accepting both shapes costs nothing and refusing a day
         * would be a contract decision nobody has asked for. The only inputs
         * newly rejected are the ones that used to 500.
         */
        expiresAt: requestTimestamp().nullable().optional(),
        receivedAt: requestTimestamp().nullable().optional(),
        unitCostAmount: z.number().nonnegative().max(MAX_UNIT_COST).nullable().optional(),
        unitCostCurrency: z.string().max(8).nullable().optional(),
        initialQuantity: z.number().nonnegative().max(MAX_STOCK_QUANTITY).nullable().optional(),
    })
    .strip();

export const UpdateLotFields = z
    .object({
        /** `null` takes the lot out of its storage place. */
        locationId: z.string().min(1).nullable().optional(),
        /** Euro per unit of the lot. `null` = no price; `0` = it was free. */
        unitCostAmount: z.number().nonnegative().max(MAX_UNIT_COST).nullable().optional(),
    })
    .strip();

/** At least one, so a PATCH cannot silently mean "nothing". */
export const UpdateLotSchema = UpdateLotFields.refine(
    (body) => body.locationId !== undefined || body.unitCostAmount !== undefined,
    'Send locationId, unitCostAmount or both.',
);

/**
 * «Нова доставка»: a product, how much of it, and optionally what it cost — one
 * call that records the product, the lot, the stock and the purchase together.
 *
 * The field names are shared by the web form, the phone and the assistant's
 * proposal. The object is separate from its rules because a ZodEffects cannot
 * be extended, and a caller that only wants the shape should not retype it.
 */
export const ReceiveDeliveryFields = z
    .object({
        /** An existing product… */
        itemId: z.string().min(1).nullable().optional(),
        /** …or a new one, with the bounds of the product form. Exactly one of the two. */
        newItem: CreateItemSchema.omit({ sku: true }).nullable().optional(),
        quantity: z.number().positive().max(MAX_STOCK_QUANTITY),
        /** What the quantity AND the unit price were typed in. Omitted = the product's own unit. */
        unitId: z.string().min(1).nullable().optional(),
        /** Euro. At most one of the two; neither = the delivery has no price. */
        unitCostAmount: z.number().nonnegative().max(MAX_UNIT_COST).nullable().optional(),
        totalCostAmount: z.number().nonnegative().max(MAX_MONEY).nullable().optional(),
        /** Omitted = now. */
        receivedAt: requestTimestamp().nullable().optional(),
        expiresAt: requestTimestamp().nullable().optional(),
        /** Omitted = the day and the next free number of that day. */
        lotCode: z.string().min(1).max(120).nullable().optional(),
        locationId: z.string().min(1).nullable().optional(),
        supplier: z.string().max(200).nullable().optional(),
        /** Also write the purchase to «Разходи». Needs a price above zero. */
        recordPurchase: z.boolean().optional(),
    })
    .strip();

export const ReceiveDeliverySchema = ReceiveDeliveryFields.superRefine((body, issue) => {
    if ((body.itemId == null) === (body.newItem == null)) {
        issue.addIssue({ code: 'custom', path: ['itemId'], message: 'Send itemId or newItem, exactly one of the two.' });
    }
    if (body.unitCostAmount != null && body.totalCostAmount != null) {
        issue.addIssue({
            code: 'custom',
            path: ['totalCostAmount'],
            message: 'Send unitCostAmount or totalCostAmount, not both.',
        });
    }
});

/**
 * «Преброй какво имаш». A product that is not sent keeps the balance it has.
 * The price is for a product with nothing in the books yet, and is not read for
 * any other: a re-sent count finds the lot its first sending made.
 */
export const StockCountSchema = z
    .object({
        /** The first day whose use comes off the count: today or tomorrow, as the farm sees it. */
        from: z.string().regex(DAY_KEY_PATTERN),
        lines: z
            .array(
                z
                    .object({
                        itemId: z.string().min(1),
                        /** What is there before anything used on the first day. */
                        quantity: z.number().nonnegative().max(MAX_STOCK_QUANTITY),
                        /** What the quantity AND the price were typed in. Omitted = the product's own unit. */
                        unitId: z.string().min(1).nullable().optional(),
                        /** Euro. */
                        unitCostAmount: z.number().nonnegative().max(MAX_UNIT_COST).nullable().optional(),
                    })
                    .strip(),
            )
            .max(1000)
            .refine((lines) => new Set(lines.map((l) => l.itemId)).size === lines.length, 'A product is counted once.'),
    })
    .strip();

export const ReceiveSchema = z.object({ quantity: z.number().positive().max(MAX_STOCK_QUANTITY) }).strip();

export const AdjustSchema = z
    .object({ delta: z.number().min(-MAX_STOCK_QUANTITY).max(MAX_STOCK_QUANTITY).refine((n) => n !== 0, 'delta must be non-zero'), reason: z.string().min(1).max(500) })
    .strip();

/** Withdrawing a harvest recorded by mistake. The reason goes on the ledger and the audit trail. */
export const WithdrawHarvestSchema = z.object({ reason: z.string().min(1).max(500) }).strip();

export const LedgerQuerySchema = z
    .object({
        limit: z.coerce.number().int().min(1).max(100).optional(),
        cursor: z.string().optional(),
    })
    .strip();

/** A file of the farm's library, to link to a lot or take off it. */
export const LotDocumentSchema = z.object({ documentId: z.string().min(1).max(64) }).strip();
