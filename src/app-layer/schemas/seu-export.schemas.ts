/**
 * The СЕУ pack's one input (#3540): which block, or the whole farm when left out.
 */
import { z } from '@/lib/openapi/zod';

export const SeuExportQuerySchema = z.object({
    locationId: z.string().min(1).max(64).optional().openapi({
        description: 'One block; leave out for every parcel on the farm.',
    }),
});

/** A GeoJSON Polygon or MultiPolygon, WGS84 — a ФБ as the map drew it. */
const BlockGeometry = z
    .object({
        type: z.enum(['Polygon', 'MultiPolygon']),
        coordinates: z.array(z.any()).min(1),
    })
    .openapi({ description: 'The ФБ outline as `/ortho/blocks` or `/ortho/blocks/search` returned it (GeoJSON, WGS84).' });

/** The selection on the orthophoto map (#3629): МЗХ physical blocks, 1–200. */
export const SeuBlocksBodySchema = z.object({
    blocks: z
        .array(
            z.object({
                id: z.string().regex(/^\d{5}-\d{1,6}(?:-\d{1,4})?$/).openapi({ description: 'PHBIDENT, e.g. 56722-1346.' }),
                geometry: BlockGeometry,
            }),
        )
        .min(1)
        .max(200),
});
export type SeuBlocksBody = z.infer<typeof SeuBlocksBodySchema>;
