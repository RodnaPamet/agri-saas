/**
 * Surface water and the no-fertiliser strips per parcel (roadmap step 2, #3521).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { op } from './helpers';

const ParcelParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
    parcelId: z.string().openapi({ param: { name: 'parcelId', in: 'path' } }),
});

const WaterKind = z.enum([
    'river', 'stream', 'lake', 'reservoir', 'pond', 'fishpond', 'canal', 'irrigation-canal',
    'drainage-canal', 'drain', 'swamp', 'wetland', 'spring', 'facility', 'ravine', 'other',
]).openapi('WaterKind');

export const WaterStripsSchema = z
    .object({
        parcelId: z.string(),
        status: z.enum(['measured', 'unknown']),
        unknownReason: z.enum(['no-outline', 'invalid-outline']).nullable(),
        outlineRepaired: z.boolean(),
        parcelAreaHa: z.number().nullable(),
        nearest: z.array(z.object({
            source: z.enum(['kkkr', 'osm']),
            kind: WaterKind,
            name: z.string().nullable(),
            distanceM: z.number(),
        })).openapi({ description: 'Nearest first, within 50 m, at most five. Empty means none FOUND — read `sources` for what was looked at.' }),
        strips: z.array(z.object({ metres: z.union([z.literal(5), z.literal(10), z.literal(50)]), areaHa: z.number() })).openapi({
            description: 'The parcel area within each width of any counted water.',
        }),
        widthPending: z.literal('slope').openapi({
            description: 'Which width applies depends on the slope (ДЗЕС 4: 5 m up to 5%, 10 m up to 10%, 50 m beyond). Not decided here; never guess one.',
        }),
        sources: z.object({
            cadastre: z.enum(['checked', 'not-indexed', 'no-settlement']).openapi({
                description: '`checked` covers the parcel\'s own settlement; water just over a settlement line is not in it.',
            }),
            osm: z.enum(['checked', 'not-loaded']),
            osmDataAsOf: z.string().datetime().nullable(),
        }),
        osmAttribution: z.boolean().openapi({ description: 'OSM rows contributed: show «© OpenStreetMap contributors».' }),
    })
    .openapi('WaterStrips');

export function registerWaterStripsPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/water-strips',
        operationId: 'getParcelWaterStrips',
        summary: 'Surface water near a parcel and the no-fertiliser strips',
        description:
            'The cadastre\'s water parcels (КККР), then OpenStreetMap, measured on the server. Ponds, fish '
            + 'ponds, ravines, water facilities and marsh count (owner ruling 2026-12-18).',
        tags: ['Water strips'],
        params: ParcelParams,
        success: { status: 200, description: 'The water and strips.', schema: WaterStripsSchema },
    });
}
