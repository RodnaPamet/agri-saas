/**
 * Request shape for the farmer's own nitrate-zone statement (#3525).
 *
 * `inZone` is REQUIRED and nullable: `null` withdraws the statement, and a
 * missing key is refused rather than read as "withdraw", because a client that
 * forgot the field must not silently erase what the farmer said.
 */
import { z } from '@/lib/openapi/zod';

export const DeclareNitrateZoneSchema = z
    .object({
        inZone: z.boolean().nullable(),
    })
    .openapi('DeclareNitrateZone');
