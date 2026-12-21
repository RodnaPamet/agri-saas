/**
 * Cadastre lookup BY IDENTIFIER — the response of
 * `GET /api/t/{tenantSlug}/cadastre/parcels/lookup?ids=` (#3307).
 *
 * ONE definition for three readers: the route's return type is `z.infer` of
 * these schemas, every outline is validated with the SAME geometry schema
 * before it is stored in the lookup index and again before it is sent, and the
 * published spec is generated from them. A hand-written TypeScript interface
 * beside a Zod mirror would be two spellings of one payload, free to drift —
 * the reason `openapi-response-shapes-ratchet` asks for a single source of
 * truth.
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
            'The parcel outline as GeoJSON **Polygon or MultiPolygon** in WGS84 (lon, lat). The КАИС ' +
            'source is reprojected from КС2005 by the same pipeline as a parcel import, which yields ' +
            'a MultiPolygon today; decode both anyway. Rings have at least four positions and every ' +
            'coordinate is in range — an outline that fails that check is never sent, and its id is ' +
            'never reported in `notFound` (it is unavailable instead).',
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
                    'The settlement code (ЕКАТТЕ) — the five digits the identifier starts with, as a ' +
                    'string with its leading zeros. Nullable for compatibility; the КАИС source always ' +
                    'fills it.',
                example: '68134',
            }),
            nusetype: z.string().nullable().openapi({
                description:
                    'The land-use code (НТП) — the КАИС archive’s `usecode` column, verbatim — or null ' +
                    'when the archive has none. A code, not a label: map it yourself or do not show it.',
                example: '2500',
            }),
            locality: z.string().nullable().optional().openapi({
                description:
                    'The местност the КАИС archive names for the parcel (its `place` column, as published — ' +
                    'usually capitals), or null when it names none. Sent by `/cadastre/parcels/by-locality`; ' +
                    'absent from the reads that do not select it (#3666).',
                example: 'ДИНИЩЕТО',
            }),
        }),
    })
    .openapi('CadastreLookupFeature', {
        description:
            'One parcel from the КАИС OpenData «поземлени имоти» archive of its settlement, trimmed to ' +
            'three properties.',
    });

export const CadastreLookupResponseSchema = z
    .object({
        configured: z.boolean().openapi({
            description:
                'False when this deployment has no cadastre source (КАИС OpenData is not configured). ' +
                '`features`, `notFound` and `pending` are then empty and `unavailable` is false — hide ' +
                'the search rather than report every id as missing.',
        }),
        unavailable: z.boolean().openapi({
            description:
                'True when at least one valid id could not be answered: its settlement’s archive could ' +
                'not be fetched or read (a failure is remembered for about ten minutes, so asking again ' +
                'at once does not help), or the archive has the parcel with an outline that is not a ' +
                'usable polygon. Those ids are in NONE of `features`, `notFound` and `pending` — nothing ' +
                'is known about them, so none is reported as not found. Every other id is answered as ' +
                'usual: one settlement failing says nothing about another.',
        }),
        features: z.array(CadastreLookupFeatureSchema).openapi({
            description:
                'The parcels found, in the order their ids were sent. One id can in principle match ' +
                'more than one feature; each is sent.',
        }),
        notFound: z.array(z.string()).openapi({
            description:
                'Normalised valid ids the source does not have — a definite answer, unlike ' +
                '`unavailable` and `pending`: the settlement’s archive was read and holds no such ' +
                'parcel, or a complete walk of the КАИС directory found no such settlement. (A ' +
                'settlement that is listed but whose archive is missing is `unavailable`, not this.) ' +
                'In the order they were sent.',
        }),
        invalid: z.array(z.string()).openapi({
            description:
                'The inputs that are not a cadastral identifier, as they were received (before ' +
                'trimming), each once. They never reach the cadastre source. Filled whatever ' +
                '`configured` and `unavailable` say.',
        }),
        pending: z.array(z.string()).openapi({
            description:
                'Normalised valid ids whose settlement archive is being fetched from КАИС or indexed ' +
                'right now, or is waiting its turn — at most three new settlements start per request ' +
                'and per deployment at once, and the rest are started by later requests. Nothing is ' +
                'known about these ids yet: ask again for them after `retryAfterSeconds`. A settlement ' +
                'already in storage is usually ready on the first retry; one that has to be fetched ' +
                'takes longer. In the order they were sent.',
        }),
        retryAfterSeconds: z.number().int().positive().nullable().openapi({
            description:
                'Whole seconds to wait before asking again about `pending`. Set — together with a ' +
                '`Retry-After` header carrying the same number — exactly when `pending` is non-empty; ' +
                'null otherwise.',
            example: 5,
        }),
    })
    .openapi('CadastreParcelLookup', {
        description:
            'Answer to a lookup by identifier. Every valid id ends up in exactly one of `features`, ' +
            '`notFound` and `pending` — or, when `configured` is false or `unavailable` is true, ' +
            'possibly in none, because nothing is known about it.',
    });

export type CadastreLookupFeature = z.infer<typeof CadastreLookupFeatureSchema>;
export type CadastreLookupResponse = z.infer<typeof CadastreLookupResponseSchema>;
