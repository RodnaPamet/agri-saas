/**
 * Slope per parcel from the Copernicus elevation model (roadmap step 3, #3521).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { op } from './helpers';

const ParcelParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
    parcelId: z.string().openapi({ param: { name: 'parcelId', in: 'path' } }),
});

const share = z.number().min(0).max(1);

export const ParcelSlopeSchema = z
    .object({
        parcelId: z.string(),
        status: z.enum(['measured', 'unknown']),
        unknownReason: z.enum(['no-outline', 'elevation-pending', 'no-elevation']).nullable().openapi({
            description:
                '`elevation-pending`: the elevation tile under the parcel has not been fetched yet; a daily job '
                + 'fetches it, so the slope fills in by itself. `no-elevation`: the model has no ground there '
                + '(open sea) or no pixel falls inside the outline. Never read either as flat.',
        }),
        box: z
            .object({ west: z.number(), south: z.number(), east: z.number(), north: z.number() })
            .nullable()
            .openapi({ description: "The outline's bounding box, WGS84 degrees; null without an outline." }),
        labelPoint: z
            .object({ lon: z.number(), lat: z.number() })
            .nullable()
            .openapi({
                description:
                    'Where to put the slope label on a map: the centre of the largest circle that fits inside the '
                    + 'outline, so it is always inside the field — a centroid is not, for an L- or crescent-shaped one.',
            }),
        meanDeg: z.number().nullable(),
        medianDeg: z.number().nullable(),
        p90Deg: z.number().nullable(),
        meanPct: z.number().nullable(),
        medianPct: z.number().nullable(),
        bands: z
            .object({
                degrees: z.object({ under3: share, from3to6: share, from6to12: share, over12: share }),
                percent: z.object({ upTo5: share, from5to10: share, over10: share }),
            })
            .nullable()
            .openapi({
                description: 'Area shares, 0–1. `degrees` are the nitrate programme\'s bands, `percent` ДЗЕС\'s; both come from one measurement.',
            }),
        pixels: z.number().int().nullable(),
        pixelM: z.number().nullable(),
        lowConfidence: z.boolean().openapi({
            description: 'Too few ~26 m pixels to call with confidence. The model is a SURFACE model: tree lines and buildings read as terrain.',
        }),
        attribution: z.string().openapi({ description: 'The Copernicus credit to show beside any slope.' }),
    })
    .openapi('ParcelSlope');

export function registerParcelSlopePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/slope',
        operationId: 'getParcelSlope',
        summary: 'How steep a parcel is, by both orders\' bands',
        description:
            'From the Copernicus GLO-30 elevation model held in our own database (Earth Engine stays '
            + 'research-only). Terrain facts only: which strip or nitrogen rule a slope triggers is decided '
            + 'where the answers meet, not here.',
        tags: ['Parcel slope'],
        params: ParcelParams,
        success: { status: 200, description: 'The slope.', schema: ParcelSlopeSchema },
    });
}
