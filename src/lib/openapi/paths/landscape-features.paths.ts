/**
 * ДЗЕС 8б landscape features per parcel, detected from canopy heights (#3575,
 * roadmap step 5).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op } from './helpers';
import {
    CreateLandscapeFeatureSchema,
    DecideLandscapeFeatureSchema,
    ReshapeLandscapeFeatureSchema,
} from '@/app-layer/schemas/landscape-features.schemas';

const ParcelParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
    parcelId: z.string().openapi({ param: { name: 'parcelId', in: 'path' } }),
});
const FeatureParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
    featureId: z.string().openapi({ param: { name: 'featureId', in: 'path' } }),
});

const MultiPolygon = z
    .object({ type: z.literal('MultiPolygon'), coordinates: z.array(z.array(z.array(z.array(z.number())))) })
    .openapi({ description: 'GeoJSON MultiPolygon, WGS84.' });

const Kind = z.enum(['SINGLE_TREE', 'TREE_ROW', 'TREE_GROUP', 'HEDGEROW', 'LOW_SCRUB', 'GREEN_PART']).openapi({
    description:
        'ДЗЕС 8б: a single tree (crown 4 m or more), a tree row (crowns at most 5 m apart), a tree group '
        + '(up to 0.3 ha), a hedge or woody strip (1–15 m wide). Woodland over 0.3 ha is not one and is left out. '
        + '`LOW_SCRUB` (#3584) is NOT a ДЗЕС 8 feature: an area of 0.1–1 ha on arable land that stayed green '
        + 'in two or more months when the field was bare — possible scrub under 2 m to check on the ground. '
        + 'Its `maxHeightM` is 0 (unknown) and its `imageryDate` null; word it as an area to check, never as a '
        + 'feature to keep. A client that does not know it shows a generic row. '
        + '`GREEN_PART` is the same finding over 1 ha: a PART of the field — another crop, a meadow or an unused '
        + 'part — shown by its area, not as scrub (owner 2026-12-19).',
});

export const LandscapeFeatureSchema = z
    .object({
        id: z.string(),
        kind: Kind,
        status: z.enum(['SUGGESTED', 'CONFIRMED']).openapi({
            description: 'SUGGESTED until the farmer confirms it. Deleted features are not listed.',
        }),
        geometry: MultiPolygon,
        areaM2: z.number(),
        lengthM: z.number().openapi({ description: 'Long side of its oriented envelope.' }),
        widthM: z.number().openapi({ description: 'Short side of its oriented envelope.' }),
        maxHeightM: z.number().openapi({ description: 'Tallest canopy pixel inside it.' }),
        imageryDate: z.string().nullable().openapi({
            description: 'When the imagery under it was taken (YYYY-MM-DD). The map mixes 2010–2020 imagery; say how old it is.',
        }),
        source: z.string().openapi({ description: '`meta-chm-v1`, or `farmer` once redrawn.' }),
        satelliteCheck: z.enum(['PRESENT', 'CLEARED_SUSPECT', 'TOO_SMALL', 'NO_DATA']).nullable().openapi({
            description:
                'The 12-month Sentinel-2 check: `CLEARED_SUSPECT` — last summer it went bare with the field after '
                + 'harvest, or never turned green in a field that stayed green, so it may have been cut; say «вероятно изсечен — проверете на място», never a finding. '
                + '`TOO_SMALL` — under three 10 m pixels on the satellite\'s grid, whatever the weather. `NO_DATA` — large enough, but too few clear pixels in every summer month. Null until a summer of NDVI is stored.',
        }),
        satelliteCheckedAt: z.string().datetime().nullable(),
    })
    .openapi('LandscapeFeature');

export const ParcelLandscapeFeaturesSchema = z
    .object({
        parcelId: z.string(),
        scannedAt: z.string().datetime().nullable().openapi({ description: 'Null until the parcel has been scanned.' }),
        scanPending: z.boolean().openapi({ description: 'A scan was queued by this read; ask again in a minute.' }),
        features: z.array(LandscapeFeatureSchema),
        woodlandM2: z.number().openapi({ description: 'Woodland over 0.3 ha within reach, left out: not a ДЗЕС 8 feature.' }),
        noCutting: z
            .object({ from: z.string(), to: z.string() })
            .openapi({ description: 'ДЗЕС 8в: no cutting hedges or trees between these days (MM-DD).' }),
        attribution: z.string().openapi({ description: 'The canopy map credit (CC BY 4.0) to show beside the features.' }),
    })
    .openapi('ParcelLandscapeFeatures');

export function registerLandscapeFeaturePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/landscape-features',
        operationId: 'getParcelLandscapeFeatures',
        summary: 'ДЗЕС 8б landscape features on and within 5 m of a parcel',
        description:
            'Detected from Meta\'s 1 m canopy-height map (CC BY 4.0): canopy of 2 m or more, classified by the '
            + 'ДЗЕС 8 sizes. Suggestions until the farmer confirms them. Decision support, not a ДФЗ verdict.',
        tags: ['Landscape features'],
        params: ParcelParams,
        extraResponses: codedErrorResponses({ 404: 'PARCEL_NOT_FOUND.' }),
        success: { status: 200, description: 'The features.', schema: ParcelLandscapeFeaturesSchema },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/landscape-features',
        operationId: 'createLandscapeFeature',
        summary: 'Mark a landscape feature on the parcel',
        description:
            'A feature the farmer drew (#3619): its ДЗЕС 8б kind and outline. CONFIRMED and the farmer\'s from the start '
            + '(`source: farmer`), measured like a redraw; its height is unknown (`maxHeightM` 0), so show its size only. '
            + 'It must touch the parcel or the 5 m around it, as the scan reads.',
        tags: ['Landscape features'],
        params: ParcelParams,
        body: CreateLandscapeFeatureSchema,
        createsOnce: true,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, LANDSCAPE_FEATURE_GEOMETRY_INVALID (not a Polygon or MultiPolygon), LANDSCAPE_FEATURE_OFF_PARCEL (does not touch the parcel or the 5 m around it).',
            404: 'PARCEL_NOT_FOUND.',
        }),
        success: { status: 201, description: 'Marked.', schema: z.object({ id: z.string() }).openapi('LandscapeFeatureCreated') },
    });
    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/agro/landscape-features/{featureId}',
        operationId: 'decideLandscapeFeature',
        summary: 'Confirm or delete a landscape feature, or change its kind',
        description:
            'DELETED hides the suggestion — it does not record that the trees are gone — and a rescan does not bring it back. '
            + '`kind` (#3619) changes what it is, to one of the ДЗЕС 8б kinds; with both, the kind first. At least one of the two.',
        tags: ['Landscape features'],
        params: FeatureParams,
        body: DecideLandscapeFeatureSchema,
        extraResponses: codedErrorResponses({
            404: 'LANDSCAPE_FEATURE_NOT_FOUND: not this farm\'s, or already deleted.',
        }),
        success: {
            status: 200,
            description: 'The decision.',
            schema: z
                .object({
                    id: z.string(),
                    status: z.enum(['CONFIRMED', 'DELETED']).optional(),
                    kind: z.enum(['SINGLE_TREE', 'TREE_ROW', 'TREE_GROUP', 'HEDGEROW']).optional(),
                })
                .openapi('LandscapeFeatureDecision'),
        },
    });
    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/agro/landscape-features/{featureId}/geometry',
        operationId: 'reshapeLandscapeFeature',
        summary: 'Redraw a landscape feature',
        description: 'The new outline replaces the detected one; the feature becomes the farmer\'s (`source: farmer`), confirmed, and is measured again.',
        tags: ['Landscape features'],
        params: FeatureParams,
        body: ReshapeLandscapeFeatureSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, LANDSCAPE_FEATURE_GEOMETRY_INVALID (not a Polygon or MultiPolygon).',
            404: 'LANDSCAPE_FEATURE_NOT_FOUND: not this farm\'s, already deleted, or the outline is empty.',
        }),
        success: { status: 200, description: 'Redrawn.', schema: z.object({ id: z.string() }).openapi('LandscapeFeatureReshaped') },
    });
}
