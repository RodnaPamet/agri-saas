import { z } from 'zod';

import { MARKER_NOTE_MAX } from '@/app-layer/usecases/farm-markers';

/** A marker: a WGS84 point and a note, which may be empty (#3661). */
export const FarmMarkerCreateSchema = z.object({
    lat: z.number().min(-90).max(90),
    lon: z.number().min(-180).max(180),
    note: z.string().max(MARKER_NOTE_MAX).nullable().optional(),
});

/** Any subset; a moved marker sends both coordinates. */
export const FarmMarkerUpdateSchema = z.object({
    lat: z.number().min(-90).max(90).optional(),
    lon: z.number().min(-180).max(180).optional(),
    note: z.string().max(MARKER_NOTE_MAX).nullable().optional(),
});
