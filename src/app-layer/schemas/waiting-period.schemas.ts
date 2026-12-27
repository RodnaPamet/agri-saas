import { z } from 'zod';

import { DAY_KEY_PATTERN } from '@/lib/calendar-day-key';
import { csvIdField } from '@/lib/validation/query-params';

/** `GET /journal/waiting-period`. Parcels, whole blocks, or both. */
export const WaitingPeriodQuerySchema = z
    .object({
        parcelIds: csvIdField({ maxValues: 200, maxLength: 64 }),
        locationIds: csvIdField({ maxValues: 100, maxLength: 64 }),
        day: z.string().regex(DAY_KEY_PATTERN).refine((day) => !Number.isNaN(Date.parse(`${day}T00:00:00Z`)), 'Not a day'),
    })
    .strict();
