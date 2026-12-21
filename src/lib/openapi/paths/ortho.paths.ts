/**
 * «Ортофотокарта» — МЗХ orthophoto, flight dates and physical blocks (#2421).
 *
 * The phone builds against this, so the three answers a tile can give are
 * documented as a table rather than left to be discovered: the difference
 * between 204 and 503 is a behavioural contract, not an implementation note.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op } from './helpers';

const TenantParams = z.object({ tenantSlug: z.string() });

const TileParams = TenantParams.extend({
    z: z.string().openapi({ description: 'Web Mercator zoom, 10-19.' }),
    x: z.string(),
    y: z.string().openapi({ description: 'May carry a `.jpg` suffix from a tile template.' }),
});

const BboxQuery = z.object({
    bbox: z.string().openapi({
        description:
            '`minLon,minLat,maxLon,maxLat` — LONGITUDE first, the GeoJSON order. Refused above '
            + '0.5° on either axis, so one request cannot sweep the country.',
        example: '24.39,43.07,24.41,43.09',
    }),
});

const Coverage = z
    .object({
        year: z.number().int().nullable().openapi({
            description:
                'The newest flight year with imagery over this area, or null when none has. Null '
                + 'is an ORDINARY answer, not a failure — about two thirds of the country is '
                + 'uncovered in any single year.',
        }),
        flightDate: z.string().nullable().openapi({
            description:
                '`YYYY-MM-DD`, the calendar day **in Bulgaria**. The source stores a local date '
                + 'serialised as UTC (`2023-10-13T21:00:00Z` is midnight in Sofia on the 14th), so '
                + 'this is resolved in `Europe/Sofia` — reading it as UTC reports the flight a day '
                + 'early.',
        }),
        attribution: z.string().openapi({ example: 'Ортофото: МЗХ' }),
    })
    .openapi('OrthoCoverage');

const Blocks = z
    .object({
        type: z.literal('FeatureCollection'),
        year: z.number().int().nullable().openapi({
            description:
                'The **physical-block (ФБ) year** — the `Physical_Blocks_YYYY` layer these '
                + 'outlines came from. **Not the photo\u2019s year**, which is '
                + '`/ortho/coverage`\u2019s `year` and can differ.\n\n'
                + 'The Ministry renumbers ФБ between years, so this is the number to show '
                + 'beside the outlines: the same area returns `56722-1921/1922` from the 2023 '
                + 'layer and `56722-499/500/503` from 2025. A farmer comparing their own '
                + 'parcels against a neighbour\u2019s otherwise sees two numbering schemes on one '
                + 'screen and cannot tell which matches their documents.\n\n'
                + 'Blocks come from the NEWEST layer that answers with labelled features over '
                + 'the bbox, searched newest first. Two consequences worth knowing. An outline '
                + 'may not match an older photo where a block was redrawn \u2014 accepted '
                + 'deliberately, because a current, consistent numbering beats an outline that '
                + 'matches the pixels and no document. And some years carry a DIFFERENT '
                + 'product: 2021 and 2022 answer with `ELGIDENT` eligible-area elements and no '
                + '`PHBIDENT`, so they are skipped rather than drawn.\n\n'
                + '`null` means no layer could be established for the area \u2014 every candidate '
                + 'year failed or returned nothing usable. It is not cached, so a later '
                + 'request will try again.',
            example: 2025,
        }),
        truncated: z.boolean().openapi({
            description:
                'True when the server’s cap cut the list. **Read it** — a cut list that does '
                + 'not say so is indistinguishable from a complete one, and the farmer would see a '
                + 'map missing blocks with nothing to indicate it.',
        }),
        features: z.array(
            z.object({
                type: z.literal('Feature'),
                geometry: z.unknown().openapi({
                    description: 'Polygon or MultiPolygon in EPSG:4326, lon/lat.',
                }),
                properties: z.object({
                    id: z.string().openapi({
                        description: 'The Ministry’s `PHBIDENT`, e.g. `56722-1033`.',
                        example: '56722-1033',
                    }),
                    usage: z.string().nullable().openapi({ example: 'Обработваеми земи' }),
                    usageCode: z.string().nullable().openapi({ example: '010' }),
                }),
            }),
        ),
    })
    .openapi('OrthoBlocks');

const BlockSearch = z
    .object({
        type: z.literal('FeatureCollection'),
        year: z.number().int().nullable().openapi({
            description: 'The ФБ layer’s year the blocks come from — the newest that answered. Null when none did.',
            example: 2025,
        }),
        truncated: z.boolean().openapi({ description: 'More matched than were sent (at most 50). **Read it.**' }),
        unavailable: z.boolean().openapi({
            description:
                'No layer could be asked or none answered: say the Ministry did not answer, NEVER that ' +
                'no block matches. Not cached.',
        }),
        invalid: z.boolean().openapi({
            description: 'True when `q` is not `ЕКАТТЕ-digits`. Nothing was asked.',
        }),
        features: z.array(
            z.object({
                type: z.literal('Feature'),
                geometry: z.unknown().openapi({ description: 'Polygon or MultiPolygon in EPSG:4326, lon/lat.' }),
                properties: z.object({
                    id: z.string().openapi({ description: 'The Ministry’s `PHBIDENT`.', example: '20688-1365' }),
                    usage: z.string().nullable().openapi({ example: 'Обработваеми земи' }),
                    usageCode: z.string().nullable().openapi({ example: '010' }),
                }),
            }),
        ),
    })
    .openapi('OrthoBlockSearch');

const TileBody = z.string().openapi({ type: 'string', format: 'binary' });

export function registerOrthoPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/ortho/tiles/{z}/{x}/{y}',
        operationId: 'getOrthoTile',
        summary: 'A МЗХ orthophoto tile',
        description:
            'A 256² Web Mercator JPEG from the newest flight year whose coverage polygon '
            + 'includes the tile; where that year has no photo, older years fill it. Signed-in only, so this is not an open proxy onto a government '
            + 'service, and the upstream URL never reaches the client.\n\n'
            + '**Three answers, and the difference between two of them is a contract:**\n\n'
            + '| status | meaning | what a client should do |\n'
            + '| --- | --- | --- |\n'
            + '| `200` `image/jpeg` | imagery | draw it |\n'
            + '| `204` | no imagery here, and that is FINAL | draw plain ground; safe to remember |\n'
            + '| `503` | the server could not find out | draw ground and ASK AGAIN later |\n\n'
            + 'A 204 means the Ministry has not photographed this — no covering flight year, or '
            + 'the source’s blank tile. It is safe to cache for a session. A 503 means an '
            + 'upstream failure and must NOT be remembered: caching it would show bare ground over '
            + 'land that is photographed until the client restarts.\n\n'
            + '`X-Ortho-Year` names the flight year most of the pixels came from, so a client need not '
            + 'ask `/ortho/coverage` again to label them.\n\n'
            + '**No `ETag`, deliberately.** `Cache-Control: immutable` gets the caching benefit '
            + 'without a conditional round-trip, and an `ETag` invites `If-None-Match` — a 304 '
            + 'that a client without a 304 branch would read as "not an image" and draw as ground, '
            + 'which is the same silent blank the 204/503 split exists to prevent.\n\n'
            + 'Zoom is clamped to 10-19: 25 cm native resolution means the source has nothing '
            + 'beyond z19, and below z10 one tile fans across the whole country. Behind the '
            + '`agro.orthophoto` flag AND an operator-set upstream; either absent answers 404.\n\n'
            + '**On the documented `429`: no rate limit applies to this route for a session or '
            + 'bearer caller, and a client should not build backoff for one.** That status is '
            + 'boilerplate — all 273 operations in this document carry it. The `/api/t/` limiter '
            + 'in middleware is gated on API-key auth AND on the request presenting an `iflk_` '
            + 'bearer; a cookie session or a native JWE bearer falls through untouched, and no '
            + 'tile route carries a limiter of its own.\n\n'
            + 'That is deliberate rather than an oversight. A map asks for every visible tile at '
            + 'once — 15-20 on a cold screen, another burst per pan — so a per-user budget sized '
            + 'for ordinary API traffic would throttle the map into a retry loop, which is worse '
            + 'than no budget. What actually needs protecting is the МЗХ service, and that is '
            + 'bounded server-side at four concurrent upstream requests regardless of how many '
            + 'clients ask; a cache hit costs this server almost nothing.',
        tags: ['Maps'],
        params: TileParams,
        success: {
            status: 200,
            description: 'The tile. `X-Ortho-Year` carries the flight year most of it is from.',
            content: { 'image/jpeg': TileBody },
        },
        extraResponses: {
            204: { description: 'No imagery here, and that is final. Empty body.' },
            503: {
                description:
                    'The upstream could not be reached or refused. NOT a statement about whether '
                    + 'imagery exists — ask again.',
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/ortho/coverage',
        operationId: 'getOrthoCoverage',
        summary: 'Which flight year covers an area, and when it was flown',
        description:
            'The footer under «Ортофотокарта»: «Ортофото: МЗХ, заснемане <date>».\n\n'
            + 'Resolved ONCE per area rather than per tile, which is why it is its own endpoint: '
            + 'the source serves each year as a separate layer, stacking them in one request '
            + 'returns blank, and probing year-by-year per tile would mean up to six upstream '
            + 'requests for every tile of a cold pan.\n\n'
            + '`year: null` is an ordinary answer. Each year’s flight covers roughly a third '
            + 'of the country, and an area outside Bulgaria answers null without the Ministry '
            + 'being asked at all.\n\n'
            + 'Behind the `agro.orthophoto` flag AND an operator-set upstream.',
        tags: ['Maps'],
        params: TenantParams,
        query: BboxQuery,
        success: { status: 200, description: 'The newest covering year and its flight date.', schema: Coverage },
        extraResponses: {
            ...codedErrorResponses({
                400:
                    '`ORTHO_BBOX_INVALID` — the `bbox` is malformed, out of range, inverted, or '
                    + 'wider than 0.5° on an axis. One code for all of them: every one is a client '
                    + 'bug rather than something a farmer can act on, and the message says which. '
                    + 'A well-formed box OUTSIDE Bulgaria is not an error — it answers '
                    + '`year: null`, because panning too far is not a mistake.',
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/ortho/blocks',
        operationId: 'getOrthoBlocks',
        summary: 'The Ministry’s physical blocks (ФБ) over an area',
        description:
            'GeoJSON in EPSG:4326, drawn as thin labelled outlines under the farm’s own '
            + 'parcels. `properties.id` is the Ministry’s `PHBIDENT`, which is what a farmer '
            + 'matches against a Ministry document.\n\n'
            + 'The server caps the list at its own number regardless of the area asked for, and '
            + '`truncated` says when it did. A client should still bound its own requests — but a '
            + 'cap that lives only in the client is not a cap.\n\n'
            + 'A feature arriving without `PHBIDENT` is DROPPED rather than returned unlabelled: '
            + 'an outline a farmer cannot match to a document is worse than one fewer outline.\n\n'
            + 'Behind the `agro.orthophoto` flag AND an operator-set upstream.',
        tags: ['Maps'],
        params: TenantParams,
        query: BboxQuery,
        success: { status: 200, description: 'The blocks intersecting the area.', schema: Blocks },
        extraResponses: {
            ...codedErrorResponses({
                400: '`ORTHO_BBOX_INVALID` — see `/ortho/coverage`; the same parser bounds both.',
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/ortho/blocks/search',
        operationId: 'searchOrthoBlocks',
        summary: 'The Ministry’s physical blocks (ФБ) by partial number',
        description:
            'ФБ whose number (`PHBIDENT`) STARTS WITH `q`, anywhere in Bulgaria (#3424): `20688-136` is ' +
            '20688-136 and 20688-1360 … 20688-1369. From the NEWEST ФБ layer that answers, as ' +
            '`/ortho/blocks` — the Ministry renumbers between years, and an older layer is never mixed ' +
            'in. At most 50 blocks, the first in numeric order; `truncated` says when more matched.\n\n' +
            '`q` is `ЕКАТТЕ-digits`, spaces removed. Anything else is a 200 with `invalid: true`. The ' +
            'Ministry takes seconds to answer a search; an answer is cached for an hour.\n\n' +
            'Behind the `agro.orthophoto` flag AND an operator-set upstream.',
        tags: ['Maps'],
        params: TenantParams,
        query: z.object({
            q: z.string().openapi({ description: 'The start of a ФБ number, `ЕКАТТЕ-digits`.', example: '20688-136' }),
        }),
        success: { status: 200, description: 'The blocks whose number starts with `q`.', schema: BlockSearch },
    });
}
