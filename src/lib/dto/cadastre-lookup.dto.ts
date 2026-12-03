/**
 * Cadastre lookup BY IDENTIFIER — the response of
 * `GET /api/t/{tenantSlug}/cadastre/parcels/lookup?ids=` (#3307).
 *
 * ONE definition for three readers: the route's return type is `z.infer` of
 * these schemas, the route validates every upstream geometry with the SAME
 * geometry schema before it is sent or cached, and the published spec is
 * generated from them. A hand-written TypeScript interface beside a Zod mirror
 * would be two spellings of one payload, free to drift — the reason
 * `openapi-response-shapes-ratchet` asks for a single source of truth.
 *
 * The geometry is validated by the two members of `PolygonGeometrySchema`, the
 * schema `POST …/parcels` validates its body with — so a parcel found here can
 * be handed straight to a parcel create without reshaping, and the two
 * documents cannot disagree on what a polygon is.
 */
import { z } from '@/lib/openapi/zod';
import { PolygonGeometrySchema } from '@/app-layer/schemas/geo.schemas';

/**
 * A NEW union over `PolygonGeometrySchema`'s own members, built with the
 * extended `z` — not `PolygonGeometrySchema.openapi(…)`.
 *
 * Zod 4 attaches methods to each INSTANCE when it is constructed, so a schema
 * built before `extendZodWithOpenApi` ran has no `.openapi` at all. Measured
 * while writing this: `PolygonGeometrySchema.openapi is not a function` once
 * `geo.schemas` had loaded before `@/lib/openapi/zod` — and which of the two
 * loads first depends on whatever imported what first, so it cannot be relied
 * on. The members are the same objects, so what validates is unchanged; only
 * the wrapper that carries the description is new.
 */
export const CadastreLookupGeometrySchema = z
    .discriminatedUnion('type', PolygonGeometrySchema.options)
    .openapi({
        description:
            'The parcel outline as GeoJSON **Polygon or MultiPolygon** in WGS84 (lon, lat), as ' +
            'АГКК publishes it — both occur, so decode both. Rings have at least four positions ' +
            'and every coordinate is in range. If the source returns a requested parcel whose ' +
            'outline fails that check, the whole answer is `unavailable`: that feature is never ' +
            'sent, and its id is never reported in `notFound`.',
    });

export const CadastreLookupFeatureSchema = z
    .object({
        type: z.literal('Feature'),
        geometry: CadastreLookupGeometrySchema,
        properties: z.object({
            upi: z.string().openapi({
                description:
                    'The cadastral identifier (ЕКАТТЕ.масив.имот), exactly as the request’s ' +
                    'normalised valid id — match it against what you sent after trimming, removing ' +
                    'spaces and turning a full-width dot into `.`. A string: the leading zeros of an ' +
                    'ЕКАТТЕ are significant.',
                example: '68134.8360.729',
            }),
            ekatte: z.string().nullable().openapi({
                description:
                    'The settlement code (ЕКАТТЕ) as the layer carries it, or null when the layer has ' +
                    'none. A string, five digits: a layer that stores it as a number has its leading ' +
                    'zeros put back.',
                example: '68134',
            }),
            nusetype: z.string().nullable().openapi({
                description:
                    'The layer’s land-use code (НТП), verbatim, or null. A code, not a label — map it ' +
                    'yourself or do not show it.',
                example: '3',
            }),
        }),
    })
    .openapi('CadastreLookupFeature', {
        description: 'One parcel from the АГКК «Имоти (кадастър)» layer, trimmed to three properties.',
    });

export const CadastreLookupResponseSchema = z
    .object({
        configured: z.boolean().openapi({
            description:
                'False when this deployment has no cadastre parcel source. `features` and `notFound` ' +
                'are then empty and `unavailable` is false — hide the search rather than report every ' +
                'id as missing.',
        }),
        unavailable: z.boolean().openapi({
            description:
                'True when the cadastre source failed, timed out or answered something unusable. ' +
                '`features` and `notFound` are then BOTH empty: nothing is known about the ids, so ' +
                'none of them is reported as not found. Retry later.',
        }),
        features: z.array(CadastreLookupFeatureSchema).openapi({
            description:
                'The parcels found, in the order their ids were sent. One id can in principle match ' +
                'more than one feature; each is sent.',
        }),
        notFound: z.array(z.string()).openapi({
            description:
                'Normalised valid ids the layer did not return — a definite answer, unlike ' +
                '`unavailable`. In the order they were sent.',
        }),
        invalid: z.array(z.string()).openapi({
            description:
                'The inputs that are not a cadastral identifier, as they were received (before ' +
                'trimming), each once. They never reach the cadastre source. Filled whatever ' +
                '`configured` and `unavailable` say.',
        }),
    })
    .openapi('CadastreParcelLookup', {
        description:
            'Answer to a lookup by identifier. Every valid id ends up in exactly one place: a feature ' +
            'in `features`, an entry in `notFound`, or — when `configured` is false or `unavailable` ' +
            'is true — nowhere, because nothing is known about it.',
    });

export type CadastreLookupFeature = z.infer<typeof CadastreLookupFeatureSchema>;
export type CadastreLookupResponse = z.infer<typeof CadastreLookupResponseSchema>;
