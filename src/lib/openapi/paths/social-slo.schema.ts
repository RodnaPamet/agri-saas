/**
 * The social SLO verdict (P11.2), described ONCE for the two operations that
 * return it: `/api/readyz` (as `capabilities.socialSlo`, with the window and
 * thresholds added) and the launch console's `guard.verdict` (P11.8). Two
 * hand-written copies would drift, and the launch guard acts on exactly this
 * shape.
 *
 * Deliberately not a named component, so the readyz document is unchanged by
 * the extraction.
 */
import { z } from '@/lib/openapi/zod';

export const SocialSloVerdictSchema = z.object({
    state: z.enum(['ok', 'breached', 'unknown']),
    breached: z.array(z.enum(['delivery', 'moderationQueue', 'apiErrors'])),
    delivery: z.object({
        state: z.enum(['ok', 'breached', 'insufficient', 'unknown']),
        p95Ms: z.number().nullable(),
        samples: z.number(),
        realtimeP95Ms: z.number().nullable(),
        pushP95Ms: z.number().nullable(),
    }),
    moderationQueue: z.object({
        state: z.enum(['ok', 'breached', 'empty', 'unknown']),
        oldestAgeMinutes: z.number().nullable(),
    }),
    apiErrors: z.object({
        state: z.enum(['ok', 'breached', 'insufficient', 'unknown']),
        requests: z.number(),
        errors: z.number(),
        errorRate: z.number().nullable(),
    }),
    redisMemory: z.object({
        state: z.enum(['ok', 'high', 'unbounded', 'unknown']),
        usedRatio: z.number().nullable(),
    }),
});

export const SocialSloCapabilitySchema = SocialSloVerdictSchema.extend({
    windowMinutes: z.number(),
    thresholds: z.object({
        deliveryP95MaxMs: z.number(),
        noticeMaxAgeMinutes: z.number(),
        apiErrorRateMax: z.number(),
        redisMemoryHighRatio: z.number(),
    }),
});
