/**
 * Access keys (#3463): the request shapes, shared by the routes and the spec.
 */
import { z } from '@/lib/openapi/zod';
import { ACCESS_KEY_BATCH_MAX, ACCESS_KEY_NOTE_MAX } from '@/app-layer/usecases/access-keys';

export const GenerateAccessKeysBody = z
    .object({
        count: z.number().int().min(1).max(ACCESS_KEY_BATCH_MAX),
        note: z.string().max(ACCESS_KEY_NOTE_MAX).nullish(),
    })
    .strict()
    .openapi('GenerateAccessKeysRequest');

export const RedeemAccessKeyBody = z
    .object({
        /** As typed: case, spaces, dashes and Cyrillic look-alikes are forgiven. */
        key: z.string().max(64),
    })
    .openapi('RedeemAccessKeyRequest');

export const AccessKeyRowSchema = z
    .object({
        id: z.string(),
        code: z.string(),
        note: z.string().nullable(),
        createdAt: z.string().datetime(),
        usedAt: z.string().datetime().nullable(),
        usedByEmail: z.string().nullable(),
        revokedAt: z.string().datetime().nullable(),
    })
    .openapi('AccessKeyRow');
