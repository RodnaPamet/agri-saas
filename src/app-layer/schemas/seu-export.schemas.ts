/**
 * The СЕУ pack's one input (#3540): which block, or the whole farm when left out.
 */
import { z } from '@/lib/openapi/zod';

export const SeuExportQuerySchema = z.object({
    locationId: z.string().min(1).max(64).optional().openapi({
        description: 'One block; leave out for every parcel on the farm.',
    }),
});
