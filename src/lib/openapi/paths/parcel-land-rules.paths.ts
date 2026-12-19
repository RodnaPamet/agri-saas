/**
 * «Какво важи» per parcel (roadmap step 4, #3521).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { op } from './helpers';

const DayMonthSpan = z.object({
    from: z.string().regex(/^\d{2}-\d{2}$/).openapi({ description: 'MM-DD, inclusive.', example: '11-01' }),
    to: z.string().regex(/^\d{2}-\d{2}$/).openapi({ description: 'MM-DD, inclusive; the span crosses the new year.', example: '02-20' }),
});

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
            grassedMetres: z.number().nullable().openapi({
                description:
                    'Of a 50 m strip (over 10%), the part that must be grassed: 5 m. The rest may be worked and sown but '
                    + 'not fertilised or treated (methodology чл. 11, ал. 7; РД 09-792/2025). Null otherwise.',
            }),
            setBy: z.array(z.enum(['dzes4', 'nvz'])),
            assumedInZone: z.boolean().openapi({
                description: 'The zone was unknown and the width assumes the parcel is in one (the cautious side). Say so.',
            }),
            pending: z.array(z.enum(['water', 'slope'])),
            lowConfidenceSlope: z.boolean(),
            liquidFraction: z
                .object({ metres: z.number(), areaHa: z.number().nullable() })
                .nullable()
                .openapi({
                    description:
                        'The wider strip owed when fertilising with the liquid fraction of manure (flat ground only); '
                        + 'ДЗЕС 4\'s spray ban covers it too. Null when it would be no wider. Nothing records whether a '
                        + 'farm uses it, so word it as a condition ("if you…").',
                }),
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
        nitrogenSplit: z.object({ applies: Applies, maxKgPerDecare: z.number(), preSowingShare: z.number() }).openapi({
            description:
                'ЗИУ 2.12 (РД 09-792/2025): inside a zone, over 10%, mineral nitrogen above `maxKgPerDecare` per decare '
                + 'is split — up to `preSowingShare` before sowing, the rest as top-dressing, no part above `maxKgPerDecare`.',
        }),
        nitrogenWinterBan: z
            .object({
                applies: Applies,
                half: z.enum(['south', 'north']).nullable().openapi({
                    description: 'Which half of the country the programme puts the parcel in. Null with `applies` yes: not known — give both dates.',
                }),
                south: DayMonthSpan,
                north: DayMonthSpan,
                exceptions: z.array(
                    DayMonthSpan.extend({ id: z.enum(['autumn-crops', 'bare-for-sowing', 'new-orchards']) }),
                ).openapi({ description: 'Programme I.1.3–1.5. Parcels record no sowing dates, so these are conditions, not a choice.' }),
            })
            .openapi({ description: 'The programme\'s winter ban on nitrogen fertilisers (I.1), inside a zone only.' }),
        rulesAsOf: z.string().openapi({ description: 'The newest order the rules were read from.' }),
        inputs: z.object({
            zone: z.object({ status: z.enum(['inside', 'outside', 'partial', 'unknown']), zoneNames: z.array(z.string()) }),
            slope: z.object({
                status: z.enum(['measured', 'unknown']),
                unknownReason: z.enum(['no-outline', 'elevation-pending', 'no-elevation']).nullable().openapi({
                    description: '`elevation-pending` fills in by itself once the daily elevation job has run.',
                }),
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
            + 'programme\'s slope measures, 17 kg N/дка ceiling and winter ban. Read from the orders as of '
            + '`rulesAsOf`. What depends on the farmer\'s practice (the liquid fraction of manure, what is on the '
            + 'field in winter) is given as conditions.',
        tags: ['Land rules'],
        params: ParcelParams,
        success: { status: 200, description: 'The rules and their inputs.', schema: ParcelLandRulesSchema },
    });
}
