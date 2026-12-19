/**
 * «Наклон на улица» (#3597): a street anywhere in the world, and its slope.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op } from './helpers';
import { StreetSearchQuerySchema, StreetSlopeQuerySchema } from '@/app-layer/schemas/street-slope.schemas';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const LonLat = z.tuple([z.number(), z.number()]).openapi({ description: '`[lon, lat]`, WGS84.' });
const Grade = z.object({
    percent: z.number().openapi({ description: 'Rise over run, %, always positive, one decimal.' }),
    degrees: z.number().openapi({ description: 'The same slope in degrees, one decimal.' }),
});

export const StreetSearchResultSchema = z
    .object({
        streets: z.array(
            z.object({
                osmId: z.string().openapi({ example: 'W101935356' }),
                name: z.string(),
                place: z.string().openapi({ description: 'Nominatim\'s full place line.' }),
                center: LonLat,
            }),
        ).openapi({ description: 'Roads only, each with a line to measure along. Empty when nothing matched.' }),
        attribution: z.string(),
    })
    .openapi('StreetSearchResult');

export const StreetSlopeResultSchema = z
    .object({
        osmId: z.string(),
        name: z.string(),
        place: z.string(),
        lines: z.array(z.array(LonLat)).openapi({ description: 'Every part of the street, to draw. The profile is of the longest part.' }),
        stretchM: z.number().int().openapi({ description: 'The steepest stretch is measured over this many metres (100).' }),
        surfaceModel: z.literal(true).openapi({ description: 'Always true: GLO-30 includes roofs and trees, so in a town the figures are approximate. Say so beside them.' }),
        attribution: z.object({ street: z.string(), elevation: z.string() }),
        available: z.boolean().openapi({ description: '`false` when there is no elevation tile here (open sea, or a country GLO-30 does not publish); only `reason` follows.' }),
        reason: z.enum(['no-elevation']).optional(),
        lengthM: z.number().int().optional(),
        startElevationM: z.number().int().optional(),
        endElevationM: z.number().int().optional(),
        climbM: z.number().int().optional(),
        descentM: z.number().int().optional(),
        overall: Grade.extend({ uphillFromStart: z.boolean() }).optional().openapi({ description: 'End against start over the whole length. «Start» is the first point of the OSM way, which has no meaning on the ground.' }),
        steepest: Grade.extend({
            fromM: z.number().int(),
            toM: z.number().int(),
            uphillFromStart: z.boolean(),
            line: z.array(LonLat).openapi({ description: 'The stretch itself, to draw over the street.' }),
        }).optional(),
        profile: z.array(z.object({ distanceM: z.number(), elevationM: z.number() })).optional().openapi({ description: 'Heights every 10 m along the line.' }),
    })
    .openapi('StreetSlopeResult');

export function registerStreetSlopePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/terrain/streets',
        operationId: 'searchStreets',
        summary: 'Find a street anywhere in the world',
        description:
            'OpenStreetMap\'s Nominatim, under its usage policy: search on submit, NEVER per keystroke; the '
            + 'whole deployment shares one search a second, so a busy moment answers 429 `GEOCODER_BUSY` — wait '
            + 'a few seconds and ask again. A query starting with «улица» / «ул.» is retried without it, because '
            + 'OSM names Bulgarian streets without the word. A found street is cached for a week, a search that found none for an hour.'
            + ' **The platform farm only**, for now (owner 2026-12-19): every other farm gets 404 `NOT_FOUND`, as if the route did '
            + 'not exist; clients show the feature only where the farm\'s `isPlatform` is true.',
        tags: ['Terrain'],
        params: TenantParams,
        query: StreetSearchQuerySchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_BODY: q is not 3–200 characters, or lang is not bg/en.',
            404: 'NOT_FOUND: this farm is not the platform farm.',
            429: 'GEOCODER_BUSY: the shared street search is busy or unreachable; try again shortly.',
        }),
        success: { status: 200, description: 'The streets found.', schema: StreetSearchResultSchema },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/terrain/streets/{osmId}/slope',
        operationId: 'getStreetSlope',
        summary: 'How steep a street is along its length, in % and degrees',
        description:
            'Heights every 10 m along the street from Copernicus GLO-30 (read off AWS, nothing stored), then the '
            + 'overall grade, the steepest 100 m, climb and descent. GLO-30 is a 30 m SURFACE model — roofs and '
            + 'trees are in it — so show `surfaceModel`\'s caveat beside the figures. The platform farm only, as '
            + '`searchStreets` says.',
        tags: ['Terrain'],
        params: TenantParams.extend({
            osmId: z.string().openapi({ param: { name: 'osmId', in: 'path' }, example: 'W101935356' }),
        }),
        query: StreetSlopeQuerySchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_BODY: osmId is not W… / R…, or lang is not bg/en.',
            404: 'STREET_NOT_FOUND: OpenStreetMap has no street with that id. NOT_FOUND: this farm is not the platform farm.',
            429: 'GEOCODER_BUSY: the shared street search is busy or unreachable; try again shortly.',
        }),
        success: { status: 200, description: 'The street and its slope.', schema: StreetSlopeResultSchema },
    });
}
