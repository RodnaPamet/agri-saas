/**
 * The partial cadastral-number search and a field's имоти (#3424) — the
 * responses of `GET /api/t/{slug}/cadastre/parcels/search` and
 * `GET /api/t/{slug}/locations/{id}/parcels/{parcelId}/cadastre`.
 *
 * A feature is the lookup's own (`CadastreLookupFeatureSchema`), so a client
 * decodes one kind of cadastre parcel whichever read found it.
 *
 * @module lib/dto/cadastre-search.dto
 */
import { z } from '@/lib/openapi/zod';
import { CadastreLookupFeatureSchema } from '@/lib/dto/cadastre-lookup.dto';
import { PolygonGeometrySchema } from '@/app-layer/schemas/geo.schemas';

const STATE_DESCRIPTION =
    'The settlement’s state, one per answer: `ok` — its КАИС index was read, and `features` is the ' +
    'whole answer (empty means nothing matches); `pending` — its archive is being fetched or ' +
    'indexed, ask again after `retryAfterSeconds`; `unavailable` — it could not be read just now, so ' +
    'say the cadastre did not answer, never that nothing matches; `noSettlement` — КАИС publishes no ' +
    'such settlement, or (for a field) the parcel names none and has no outline to intersect.';

const common = {
    configured: z.boolean().openapi({
        description:
            'False when this deployment has no КАИС OpenData source. Everything else is then empty — ' +
            'hide the search rather than report nothing found.',
    }),
    state: z.enum(['ok', 'pending', 'unavailable', 'noSettlement']).openapi({ description: STATE_DESCRIPTION }),
    features: z.array(CadastreLookupFeatureSchema).openapi({
        description:
            'In the numbers’ NUMERIC order, part by part (`…13.2` before `…13.10`). A parcel stored as ' +
            'several rows arrives as several features with one `upi`: join them.',
    }),
    truncated: z.boolean().openapi({
        description: 'More matched than were sent. **Read it**: a cut list must say so.',
    }),
    retryAfterSeconds: z.number().int().positive().nullable().openapi({
        description: 'Whole seconds before asking again, exactly when `state` is `pending`; else null.',
        example: 5,
    }),
};

export const CadastreSearchResponseSchema = z
    .object({
        ...common,
        invalid: z.boolean().openapi({
            description:
                'True when `q` is not a cadastral prefix — five digits, then at most two dot-separated ' +
                'parts, the last of which may be empty or partial (`20688`, `20688.13`, `20688.13.2`). ' +
                'Nothing was searched. A ФБ number (`20688-136`) is searched at `/ortho/blocks/search`.',
        }),
    })
    .openapi('CadastreSearchResponse');

export type CadastreSearchResponse = z.infer<typeof CadastreSearchResponseSchema>;

/** `GET /cadastre/parcels/by-locality` (#3666): имоти by местност. */
export const CadastreLocalitySearchResponseSchema = z
    .object({
        ...common,
        localities: z.array(z.string()).openapi({
            description:
                'The distinct местности that matched, as КАИС publishes them, in alphabetical order (at most 20). ' +
                '`features` are the parcels of these, the first 50 in numeric order.',
            example: ['ДИНИЩЕТО'],
        }),
        invalid: z.boolean().openapi({
            description: 'True when `q` has fewer than two letters or `ekatte` names no valid settlement. Nothing was searched.',
        }),
    })
    .openapi('CadastreLocalitySearchResponse');

export type CadastreLocalitySearchResponse = z.infer<typeof CadastreLocalitySearchResponseSchema>;

export const FieldCadastreResponseSchema = z
    .object({
        ...common,
        ekatte: z.string().nullable().openapi({
            description:
                'The settlement read: the parcel’s own `ekatte`, else the first five digits of its ' +
                'cadastral number, else of its name when the name starts with a settlement code. Null ' +
                'when none of them names one.',
            example: '20688',
        }),
    })
    .openapi('FieldCadastreResponse');

export type FieldCadastreResponse = z.infer<typeof FieldCadastreResponseSchema>;

/** `POST /cadastre/parcels/within` (#3459): a ФБ's outline, and its number. */
export const CadastreWithinRequestSchema = z
    .object({
        geometry: PolygonGeometrySchema.openapi({
            description: 'The physical block’s outline, GeoJSON Polygon or MultiPolygon in WGS84 — as `/ortho/blocks` sent it.',
        }),
        block: z.string().max(32).optional().openapi({
            description:
                'The ФБ number (`PHBIDENT`, e.g. `20688-1365`). Its first five digits name the settlement tried first; ' +
                'optional, and only a hint — without it the server reads the ФБ under the outline itself, and the index ' +
                'is always asked which settlements it holds there.',
            example: '20688-1365',
        }),
    })
    .openapi('CadastreWithinRequest');
