/**
 * Requests on beekeepers' notices prepared for ЕПОРД (#3620).
 */
import { z } from '@/lib/openapi/zod';

export const EpordProductSchema = z
    .object({
        productName: z.string().min(1).max(200),
        pppRegistrationNo: z.string().max(50).nullish(),
        /** The dose per decare, as ЕПОРД's «Доза на декар» asks for it. */
        dosePerDka: z.number().positive().max(100000),
        doseUnit: z.string().max(20).nullish(),
    })
    .openapi('EpordProduct');

export const EpordNoticeInputSchema = z
    .object({
        /** ISO-8601 with an offset; whole hours, as ЕПОРД rounds to them. */
        startAt: z.string().datetime({ offset: true }),
        endAt: z.string().datetime({ offset: true }),
        parcelIds: z.array(z.string().min(1)).min(1).max(50),
        products: z.array(EpordProductSchema).min(1).max(10),
    })
    .openapi('EpordNoticeInput');

export const MarkEpordBlockSchema = z
    .object({ submitted: z.boolean() })
    .openapi('MarkEpordBlock');
