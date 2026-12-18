/**
 * Nitrate vulnerable zone coverage per parcel (#3525).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { op } from './helpers';
import { DeclareNitrateZoneSchema } from '@/app-layer/schemas/nitrate-zone.schemas';

const ParcelParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
    parcelId: z.string().openapi({ param: { name: 'parcelId', in: 'path' } }),
});

const GeoJsonArea = z
    .object({
        type: z.enum(['Polygon', 'MultiPolygon']),
        coordinates: z.array(z.any()),
    })
    .openapi('NitrateZoneInsideGeometry', {
        description: 'GeoJSON (WGS84) of the part of the parcel inside the zone.',
    });

export const NitrateZoneCoverageSchema = z
    .object({
        parcelId: z.string(),
        status: z.enum(['inside', 'outside', 'partial', 'unknown']).openapi({
            description:
                '`inside` / `outside` / `partial` are COMPUTED from the parcel outline against the '
                + 'official boundary. **`outside` is not a compliance pass** — ДЗЕС still applies; '
                + 'it says only that the nitrate programme\'s zone rules do not. **`unknown` is never '
                + 'outside** — say that the answer is not known and why (`unknownReason`).',
        }),
        unknownReason: z.enum(['no-outline', 'invalid-outline', 'no-zone-data']).nullable(),
        nearBoundary: z.boolean().openapi({
            description:
                'The parcel touches the zone line by a sliver (under 100 m² AND under 1% of the '
                + 'parcel), which drawing differences alone produce. The side is decided and '
                + '`insideGeometry` is sent so the overlap can still be drawn.',
        }),
        outlineRepaired: z.boolean().openapi({
            description: 'The outline was invalid and was repaired for this measurement only; nothing was written.',
        }),
        parcelAreaHa: z.number().nullable(),
        insideAreaHa: z.number().nullable(),
        insideShare: z.number().min(0).max(1).nullable(),
        zoneNames: z.array(z.string()),
        insideGeometry: GeoJsonArea.nullable().openapi({
            description: 'The part in a zone, to draw: sent for `inside`, `partial` and near-boundary answers (so every zone parcel looks the same on a map); null otherwise.',
        }),
        designation: z
            .object({
                orderRef: z.string(),
                sourceUrl: z.string(),
                validFrom: z.string().datetime(),
                validUntil: z.string().datetime(),
                expired: z.boolean().openapi({
                    description: 'Past `validUntil`: the answer comes from a designation that has run out.',
                }),
            })
            .nullable(),
        declaration: z
            .object({ inZone: z.boolean(), declaredAt: z.string().datetime() })
            .nullable()
            .openapi({
                description:
                    'What the farmer SAID. Show it as their statement, never as a computed result, '
                    + 'and only where `status` is `unknown` — when the map can answer, the map wins.',
            }),
    })
    .openapi('NitrateZoneCoverage');

export function registerNitrateZonePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/nitrate-zone',
        operationId: 'getParcelNitrateZone',
        summary: 'Is this parcel in a nitrate vulnerable zone?',
        description:
            'Computed on the server from the parcel outline against the current official '
            + 'boundary (МОСВ, РД-900/21.10.2024), so every client shows the same answer. Never '
            + 'from the municipality name: the order designates municipalities OR PARTS of them.\n\n'
            + 'Which winter nitrogen ban applies is a SEPARATE question, answered by the parcel\'s '
            + 'province, not by `zoneNames`.',
        tags: ['Nitrate zones'],
        params: ParcelParams,
        success: { status: 200, description: 'The coverage.', schema: NitrateZoneCoverageSchema },
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/nitrate-zone',
        operationId: 'declareParcelNitrateZone',
        summary: "Record the farmer's own statement about a parcel's zone",
        description:
            '`inZone: true` / `false` records the statement; `null` withdraws it. The key is '
            + 'required. Answers with the coverage as it now reads.',
        tags: ['Nitrate zones'],
        params: ParcelParams,
        body: DeclareNitrateZoneSchema,
        success: { status: 200, description: 'The coverage, after the change.', schema: NitrateZoneCoverageSchema },
    });
}
