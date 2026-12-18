/**
 * «Какво важи» per parcel (roadmap step 4, #3521).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { op } from './helpers';

const ParcelParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
    parcelId: z.string().openapi({ param: { name: 'parcelId', in: 'path' } }),
});

const Applies = z.enum(['yes', 'no', 'unknown']).openapi('RuleApplies', {
    description: '`unknown` is never "does not apply": an input is missing. Say which.',
});

export const ParcelLandRulesSchema = z
    .object({
        parcelId: z.string(),
        inZone: Applies,
        zoneBasis: z.enum(['map', 'map-partial', 'statement', 'unknown']).openapi({
            description: '`statement`: the farmer said so where the map could not answer. Word it as theirs.',
        }),
        waterStrip: z.object({
            applies: Applies,
            metres: z.number().nullable(),
            areaHa: z.number().nullable(),
            noSprayMetres: z.number().nullable().openapi({ description: 'ДЗЕС 4 bans plant protection products in its own width too.' }),
            setBy: z.array(z.enum(['dzes4', 'nvz'])),
            assumedInZone: z.boolean().openapi({
                description: 'The zone was unknown and the width assumes the parcel is in one (the cautious side). Say so.',
            }),
            pending: z.array(z.enum(['water', 'slope'])),
            lowConfidenceSlope: z.boolean(),
        }),
        slopeTillage: z.object({ applies: Applies, lowConfidenceSlope: z.boolean() }).openapi({
            description: 'ДЗЕС 5: above 10%, tillage across the slope, on the contour, or without inversion.',
        }),
        nitrogenSlope: z.object({
            applies: Applies,
            rule: z.enum(['standard', 'anti-erosion', 'anti-erosion-subsurface', 'specialist-scheme']).nullable().openapi({
                description: '`specialist-scheme` (over 12°) is a CONDITION — fertilising only under a scheme by a fertilising and an erosion specialist — not a ban.',
            }),
        }),
        nitrogenCeiling: z.object({ applies: Applies, kgPerDecare: z.number() }),
        rulesAsOf: z.string().openapi({ description: 'The newest order the rules were read from.' }),
        inputs: z.object({
            zone: z.object({ status: z.enum(['inside', 'outside', 'partial', 'unknown']), zoneNames: z.array(z.string()) }),
            slope: z.object({
                status: z.enum(['measured', 'unknown']),
                medianDeg: z.number().nullable(),
                medianPct: z.number().nullable(),
                lowConfidence: z.boolean(),
            }),
            water: z.object({
                status: z.enum(['measured', 'unknown']),
                nearest: z.object({ kind: z.string(), name: z.string().nullable(), distanceM: z.number(), source: z.enum(['kkkr', 'osm']) }).nullable(),
            }),
        }),
        attribution: z.object({ osm: z.boolean(), copernicus: z.string().nullable() }),
    })
    .openapi('ParcelLandRules');

export function registerParcelLandRulesPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/land-rules',
        operationId: 'getParcelLandRules',
        summary: 'Which land rules apply to a parcel («Какво важи»)',
        description:
            'The nitrate-zone, water and slope answers combined: the no-fertiliser strip width along water '
            + '(the wider of ДЗЕС 4 and the nitrate programme), ДЗЕС 5 slope tillage, and inside a zone the '
            + 'programme\'s slope measures and 17 kg N/дка ceiling. Read from the orders as of `rulesAsOf`. '
            + 'Not yet covered: the winter nitrogen ban (needs the parcel\'s province) and liquid-manure widths.',
        tags: ['Land rules'],
        params: ParcelParams,
        success: { status: 200, description: 'The rules and their inputs.', schema: ParcelLandRulesSchema },
    });
}
