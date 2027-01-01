/**
 * КАИС cadastre overlays, and the farm reports.
 *
 * Two small surfaces with one thing in common: most of what they return is NOT
 * JSON, and a client that assumes it is gets bytes it cannot parse.
 *
 * ── the cadastre is an OPTIONAL integration ──
 *
 * `GET /cadastre/config` answers `{ configured }` and everything else depends
 * on it. A cadastre route degrades to an empty answer rather than an error — a
 * map with no overlay still works, and failing the request would break the map
 * for a deployment that simply has no КАИС source. A client should read
 * `configured` once and hide the layer, not infer absence from an empty result.
 *
 * **BOTH КАИС routes now say what an empty answer MEANS, and the overlay's
 * flags are the newer half (#3325).** The lookup by identifier (#3307) always
 * carried `configured`, `unavailable` and `pending` IN its answer, because
 * there an empty result would read as "these parcels do not exist" — the one
 * conclusion a failed, unconfigured or still-loading source must never
 * produce. The viewport overlay returned a bare FeatureCollection, and that is
 * exactly how its АГКК upstream came to answer 403 Forbidden to every query
 * from production for an unknown period with nobody able to tell: an empty map
 * is what an area with nothing in it looks like. It reads the same КАИС
 * OpenData index now, and carries the same kind of flags as a `cadastre`
 * foreign member on the FeatureCollection (RFC 7946 §6.1), so a client that
 * only knows GeoJSON is unaffected.
 *
 * `GET /cadastre/parcels/config` and the RASTER `/cadastre/config` are
 * different switches: the first is the КАИС OpenData source behind the vector
 * overlay and the lookup, the second the operator-configured WMS.
 *
 * ── reports: four routes, four different content types ──
 *
 *   GET  /reports/rent-roll       JSON by default, ?format=csv, ?format=pdf
 *   GET  /reports/season-recap    JSON
 *   POST /reports/season-diary    application/pdf
 *   POST /reports/year-on-farm    application/pdf
 *
 * The two PDFs are POST because generating one is a job with a body, not a
 * lookup. They return BYTES — a client must not try to decode JSON from them,
 * and the browser download path is `Content-Disposition`.
 *
 * `rent-roll` is the interesting one: the same URL answers three media types
 * chosen by a query parameter. Its CSV carries a UTF-8 BOM deliberately, so
 * that Excel opens Cyrillic lessor names correctly rather than as mojibake.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { CadastreLookupResponseSchema } from '@/lib/dto/cadastre-lookup.dto';
import { CadastreOverlayResponseSchema } from '@/lib/dto/cadastre-overlay.dto';
import {
    CadastreLocalitySearchResponseSchema,
    CadastreSearchResponseSchema,
    CadastreWithinRequestSchema,
    FieldCadastreResponseSchema,
} from '@/lib/dto/cadastre-search.dto';
import { FieldsByDistrictSchema } from '@/lib/dto/fields-by-district.dto';
import { codedErrorResponses, op, CSV_IN_BULGARIAN, EXPORT_SWITCH_NOTE } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

const SprayRecordsSummary = z
    .object({
        year: z.number().int(),
        records: z.number().int(),
        incomplete: z.array(
            z.object({
                day: z.string().openapi({ description: '`YYYY-MM-DD`, the farm’s day.' }),
                productName: z.string(),
                field: z.string().nullable().openapi({ description: '«Block / field».' }),
                missing: z.array(z.enum(['registrationNo', 'dose', 'area', 'place', 'crop', 'cropCode'])),
            }),
        ),
    })
    .openapi('SprayRecordsSummary');

export function registerCadastreAndReportPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/config',
        operationId: 'getCadastreConfig',
        summary: 'Whether the cadastre integration is available',
        description:
            'Read this ONCE and hide the layer when false. The other cadastre routes degrade to empty rather than failing, so an empty result is not evidence that the integration is missing.',
        tags: ['Cadastre'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'Availability.',
            schema: z.object({ configured: z.boolean() }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/parcels/config',
        operationId: 'getCadastreParcelsConfig',
        summary: 'Cadastre parcel-layer availability',
        description: 'The same availability answer, scoped to the parcel layer.',
        tags: ['Cadastre'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'Availability.',
            schema: z.object({ configured: z.boolean() }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/parcels',
        operationId: 'getCadastreParcels',
        summary: 'Cadastre parcels in a viewport',
        description:
            'The official КККР parcel boundaries whose bounding box touches `bbox`, from КАИС OpenData ' +
            '(#3325) — the same index the lookup by identifier reads. Draw them under the farm’s own ' +
            'fields.' +
            '\n\nA GeoJSON FeatureCollection, and never an error for an empty one — but **read the ' +
            '`cadastre` member before concluding anything from the length of `features`.** Four ' +
            'different things present as zero features and only one of them means the extent has no ' +
            'parcels: `noCoverage` (КАИС publishes per settlement and this deployment resolves an ' +
            'extent’s settlements from the farm’s OWN parcels, so away from its fields there is ' +
            'nothing to draw from), `pending` (a settlement’s archive is being fetched or indexed — ' +
            'ask again after `retryAfterSeconds`, which a `Retry-After` header repeats), `unavailable` ' +
            '(a settlement could not be fetched or read, or an outline is unusable — the boundaries ' +
            'shown are INCOMPLETE and the extent is not known to be empty), and `configured: false` ' +
            '(no КАИС source at all — hide the layer).' +
            '\n\nAn extent outside Bulgaria, or wider than 0.2° on either axis, is answered as ' +
            '`noCoverage` rather than refused. A malformed `bbox` is a 400. Not cached: it is an ' +
            'indexed read, and a cached `pending` would keep an overlay empty after its settlement ' +
            'finished indexing.',
        tags: ['Cadastre'],
        params: TenantParams,
        query: z.object({
            bbox: z
                .string()
                .optional()
                .openapi({ description: 'west,south,east,north in WGS84 degrees. Malformed → 400.' }),
        }),
        success: {
            status: 200,
            description:
                'A FeatureCollection whose `cadastre` member says what it means. Possibly empty — see the description.',
            schema: CadastreOverlayResponseSchema,
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/parcels/lookup',
        operationId: 'lookupCadastreParcels',
        summary: 'Cadastre parcels by identifier',
        description:
            'Finds parcels anywhere in Bulgaria by their cadastral identifier (`ЕКАТТЕ.масив.имот`), in ' +
            'КАИС OpenData: the «поземлени имоти» archive of the settlement the identifier starts with, ' +
            'the same archive the КАИС import reads (#3307).' +
            '\n\nEach id is trimmed and has its inner spaces removed, then must be three dot-separated ' +
            'digit groups, the first exactly five digits (the ЕКАТТЕ, whose leading zeros are kept). ' +
            'What fails comes back in `invalid` and is not an error: a request whose ids are ALL invalid ' +
            'is a 200 with nothing looked up. Duplicates count once.' +
            '\n\nRead the 200 in this order. `configured: false` — this deployment has no КАИС OpenData ' +
            'source; hide the search. (It is this answer’s own flag: `GET /cadastre/parcels/config` ' +
            'describes the viewport layer, a different source.) Then, per valid id: in `features` — ' +
            'found; in `notFound` — the settlement’s archive was read and has no such parcel, or КАИС ' +
            'does not list that settlement at all; in `pending` — that settlement’s archive is ' +
            'being fetched or indexed, so ask again for those ids after `retryAfterSeconds`; in none of ' +
            'them while `unavailable` is true — its settlement could not be fetched or read, or its ' +
            'outline is not a usable polygon, so say the cadastre did not answer rather than that the ' +
            'parcel does not exist. One settlement failing does not hide the answers for another.' +
            '\n\nThe first lookup in a settlement starts a background fetch of its archive and answers ' +
            '`pending`; a settlement the server has already indexed is answered at once, for as long as ' +
            'its archive is fresh (14 days, the КАИС import’s own reuse window). At most three new ' +
            'settlements are started per request, and at most three are fetched at a time across the ' +
            'deployment — a request naming more settlements than that gets the rest as `pending`, and ' +
            'its follow-ups start them. A settlement whose fetch failed — including one КАИС lists ' +
            'without its archive, which can happen while КАИС regenerates it — is not tried again for ' +
            'about ten minutes; its ids are unavailable meanwhile.' +
            '\n\nA complete answer carries `Cache-Control: private, max-age=3600`. One with anything ' +
            '`pending` or `unavailable`, or unconfigured, carries `no-store`, and a pending one also ' +
            'carries `Retry-After`.' +
            '\n\nA MECHANISATOR is refused at the Edge with 403 `operator_scope`, as on every ' +
            '`/cadastre` route.',
        tags: ['Cadastre'],
        params: TenantParams,
        query: z.object({
            ids: z.string().openapi({
                description:
                    'Comma-separated cadastral identifiers. The parameter may also be repeated ' +
                    '(`ids=a&ids=b`), and both forms combine. At most 20 DISTINCT valid ids; invalid ' +
                    'entries do not count towards the limit.',
                example: '68134.8360.729,43298.502.517',
            }),
        }),
        success: {
            status: 200,
            description: 'The lookup — see the operation description for how to read it.',
            schema: CadastreLookupResponseSchema,
            headers: {
                'Retry-After': {
                    description:
                        'Present exactly when `pending` is non-empty: whole seconds before asking again ' +
                        'about the pending ids — the same number as the body’s `retryAfterSeconds`.',
                    schema: { type: 'integer', minimum: 1 },
                },
            },
        },
        extraResponses: codedErrorResponses({
            400:
                '`CADASTRE_IDS_REQUIRED` — no id at all: `ids` absent, or only empty entries. Not raised ' +
                'for ids that are present but invalid; those are a 200 with `invalid` filled.\n\n' +
                '`CADASTRE_TOO_MANY_IDS` — more than `params.limit` (20) distinct valid ids. Split the ' +
                'request; nothing was looked up.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/parcels/{cadastralId}/owners',
        operationId: 'getCadastreParcelOwners',
        summary: 'The owners of one cadastral parcel',
        description:
            'For the parcel «i» page (#3474). `companies`: legal entities — companies, municipalities, the ' +
            'state, cooperatives — by name and ЕИК, from the КАИС OpenData ownership register. ' +
            '`privateOwners`: how many private persons own it; КАИС masks their names and encrypts their ЕГН ' +
            'at source, so this is a count and never a person. `lease`: the farm\'s own lessor if it leases ' +
            'this parcel, from its own records.\n\n' +
            'The first look in a settlement queues its register: `state: pending` with ' +
            '`Retry-After` while it is on its way or waiting its turn (three at a time across the deployment), ' +
            '`unavailable` when КАИС could not be read in the last ten minutes. A `ready` answer is ' +
            '`Cache-Control: private, max-age=3600`.\n\n' +
            '`CADASTRAL_ID_INVALID` (400): not a cadastral parcel number (`ЕКАТТЕ.масив.имот`).',
        tags: ['Cadastre'],
        params: TenantParams.extend({
            cadastralId: z.string().openapi({ param: { name: 'cadastralId', in: 'path' }, example: '20688.13.2' }),
        }),
        success: {
            status: 200,
            description: 'The owners — see the operation description.',
            schema: z.object({
                cadastralId: z.string(),
                state: z.enum(['ready', 'pending', 'unavailable']),
                companies: z.array(z.object({
                    name: z.string(),
                    eik: z.string(),
                    rightType: z.string().nullable(),
                    subjectKind: z.string().nullable(),
                })),
                privateOwners: z.number().int().min(0),
                sourceDate: z.string().datetime().nullable(),
                lease: z.object({
                    lessorName: z.string().nullable(),
                    lessorEik: z.string().nullable(),
                    endDate: z.string().datetime().nullable(),
                }).nullable(),
                retryAfterSeconds: z.number().int().nullable(),
            }).openapi('CadastreParcelOwners'),
            headers: {
                'Retry-After': {
                    description: 'Present exactly when `state` is `pending`: whole seconds before asking again.',
                    schema: { type: 'integer', minimum: 1 },
                },
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/parcels/search',
        operationId: 'searchCadastreParcels',
        summary: 'Cadastre parcels by partial number',
        description:
            'Parcels anywhere in Bulgaria whose cadastral number STARTS WITH `q` (#3424): `20688.13` ' +
            'is every имот of масив 13 of settlement 20688. Read from the same КАИС OpenData index as ' +
            '`/cadastre/parcels/lookup`, so a settlement not yet indexed answers `pending` and starts ' +
            'its fetch, under the same bounds.\n\n' +
            '`q` must start with the five-digit ЕКАТТЕ, which names the archive to read; spaces are ' +
            'removed and a full-width dot is read as `.`. A `q` that is not a cadastral prefix is a 200 ' +
            'with `invalid: true` and nothing searched. A ФБ number (`20688-136`) is a different ' +
            'numbering, searched at `/ortho/blocks/search`.\n\n' +
            'At most 50 parcels, the first in numeric order; `truncated` says when more matched. A ' +
            'settled answer carries `Cache-Control: private, max-age=3600`; a pending, unavailable or ' +
            'unconfigured one `no-store`, and a pending one `Retry-After`.\n\n' +
            'A MECHANISATOR is refused at the Edge with 403 `operator_scope`, as on every `/cadastre` route.',
        tags: ['Cadastre'],
        params: TenantParams,
        query: z.object({
            q: z.string().openapi({
                description: 'The start of a cadastral number: `ЕКАТТЕ`, `ЕКАТТЕ.масив` or `ЕКАТТЕ.масив.имот`, the last part possibly partial.',
                example: '20688.13',
            }),
        }),
        success: {
            status: 200,
            description: 'The search — see the operation description.',
            schema: CadastreSearchResponseSchema,
            headers: {
                'Retry-After': {
                    description: 'Present exactly when `state` is `pending`: whole seconds before asking again.',
                    schema: { type: 'integer', minimum: 1 },
                },
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/parcels/by-locality',
        operationId: 'searchCadastreByLocality',
        summary: 'Cadastre parcels by местност',
        description:
            'Имоти whose местност CONTAINS `q`, case-insensitively, within the settlements `ekatte` names (#3666; ' +
            'owner 2026-12-21): «динищ» finds «ДИНИЩЕТО». The местност is the КАИС archive\'s own `place` column; the ' +
            'address column is never stored. The settlements are read from the same index as `/cadastre/parcels/search`, ' +
            'each indexed on demand, so `state` reads the same way — `ok` once any of them is indexed.\n\n' +
            '`ekatte`: comma-separated five-digit codes, at most 10 (a phone sends its fields\' settlements). A `q` with ' +
            'fewer than two letters, or no valid code, is a 200 with `invalid: true` and nothing searched.\n\n' +
            '`localities` names the matching местности (at most 20); `features` are their parcels, the first 50 in numeric ' +
            'order, each carrying `properties.locality`; `truncated` says when more matched.\n\n' +
            'A MECHANISATOR is refused at the Edge with 403 `operator_scope`, as on every `/cadastre` route.',
        tags: ['Cadastre'],
        params: TenantParams,
        query: z.object({
            q: z.string().openapi({ description: 'Part of a местност name, two letters or more.', example: 'динищ' }),
            ekatte: z.string().openapi({ description: 'Comma-separated settlement codes, at most 10.', example: '20688,15655' }),
        }),
        success: {
            status: 200,
            description: 'The search — see the operation description.',
            schema: CadastreLocalitySearchResponseSchema,
            headers: {
                'Retry-After': {
                    description: 'Present exactly when `state` is `pending`: whole seconds before asking again.',
                    schema: { type: 'integer', minimum: 1 },
                },
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/cadastre/parcels/within',
        operationId: 'cadastreParcelsWithin',
        summary: 'The cadastre имоти inside a physical block (ФБ)',
        description:
            'The КАИС «поземлени имоти» inside an outline the client sends — a МЗХ physical block from ' +
            '`/ortho/blocks`, the farm’s own or a neighbour’s (#3459) — each with its full number and outline, in ' +
            'numeric order. An имот is inside when at least half of ITS OWN area lies within the outline.' +
            '\n\nThe settlement: the ФБ number’s first five digits (`block`), or without one those of the physical ' +
            'blocks the server finds under the outline, indexed on demand as a lookup is, AND ' +
            'any settlement the server has already indexed under the outline — a ФБ is filed under a settlement ' +
            'that is not always the cadastre’s. Read `state` as on `/cadastre/parcels/search`; `ekatte` echoes the ' +
            'hint. Nothing is written but, for a settlement not yet indexed, the start of its download.' +
            '\n\nA MECHANISATOR is refused at the Edge with 403 `operator_scope`, as on every `/cadastre` route.',
        tags: ['Cadastre'],
        params: TenantParams,
        body: CadastreWithinRequestSchema,
        success: {
            status: 200,
            description: 'The имоти inside the outline.',
            schema: FieldCadastreResponseSchema,
            headers: {
                'Retry-After': {
                    description: 'Present exactly when `state` is `pending`: whole seconds before asking again.',
                    schema: { type: 'integer', minimum: 1 },
                },
            },
        },
        extraResponses: codedErrorResponses({
            400: '`CADASTRE_OUTLINE_TOO_LARGE` — the outline is wider than `params.maxDegrees` on an axis: larger than any ФБ.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/cadastre/wms/{z}/{x}/{y}',
        operationId: 'getCadastreWmsTile',
        summary: 'Cadastre WMS raster tile',
        description:
            'A PNG proxied from the КАИС WMS service. Raster, not GeoJSON — this is the basemap-style overlay, while `/cadastre/parcels` is the queryable vector one.',
        tags: ['Cadastre'],
        params: TenantParams.extend({
            z: z.string().openapi({ param: { name: 'z', in: 'path' } }),
            x: z.string().openapi({ param: { name: 'x', in: 'path' } }),
            y: z.string().openapi({ param: { name: 'y', in: 'path' } }),
        }),
        success: {
            status: 200,
            description: 'The tile image.',
            content: { 'image/png': z.string().openapi({ format: 'binary' }) },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/reports/rent-roll',
        operationId: 'getRentRoll',
        summary: 'Rent roll and obligations',
        description:
            'THREE media types from one URL, chosen by `format`. Default is JSON; `?format=csv` is a CSV; `?format=pdf` is the Cyrillic PDF. Both file formats set `Content-Disposition: attachment`. ' +
            '\n\nRemember that rent settled in GRAIN and rent settled in MONEY are separate obligations here — the roll reports them side by side rather than summing them. `paid` and `outstanding` on a row are in that row’s `rentUnit`; a payment booked in another unit is listed in `paidOther` and is NOT deducted. Sent `private, no-store` in every format.'
            + CSV_IN_BULGARIAN
            + '\n\n`format=csv` and `format=pdf` only; the JSON needs no export permission:' + EXPORT_SWITCH_NOTE,
        tags: ['Reports'],
        params: TenantParams,
        query: z.object({
            format: z.enum(['csv', 'pdf']).optional().openapi({ description: 'Omit for JSON.' }),
            locationId: z.string().optional(),
        }),
        success: {
            status: 200,
            description: 'The rent roll, in the requested representation.',
            content: {
                'application/json': z
                    .object({})
                    .passthrough()
                    .openapi('RentRoll', { description: 'Rent by lessor with obligations and payments.' }),
                'text/csv': z.string(),
                'application/pdf': z.string().openapi({ format: 'binary' }),
            },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/reports/fields-by-district',
        operationId: 'getFieldsByDistrict',
        summary: 'Fields by землище, and sown area by year',
        description:
            '«Полета по землища» (agrent-ios #807; owner 2026-12-21). The farm’s fields grouped by землище for one HARVEST ' +
            'year, and the sown area per year. A field’s crop for a year is its «История» record for that year; for the ' +
            'current harvest year with none, its current crop. Every year is reckoned at TODAY’s areas (`areaIsToday`). ' +
            'October–December already count toward the next harvest.',
        tags: ['Reports'],
        params: TenantParams,
        query: z.object({
            year: z.string().optional().openapi({ description: 'A four-digit harvest year; omit for the current one.', example: '2026' }),
        }),
        success: { status: 200, description: 'The report.', schema: FieldsByDistrictSchema },
        extraResponses: codedErrorResponses({
            400: '`REPORT_YEAR_INVALID` — `year` is not a four-digit year between 1990 and 2100.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/reports/season-recap',
        operationId: 'getSeasonRecap',
        summary: 'Season recap figures',
        description:
            'The season’s totals. `seasonName` is NULL when the recap is all-time rather than scoped to a season — that is a mode, not a missing name. ' +
            '\n\nRead `totalYieldTonnes` and `totalNetTonnesStd` as different things: the first is GROSS, the second is moisture-standardised, and `recordsWithMoisture` says how many records could be standardised at all. `costPerHa` is null when NO row carried a cost, which is different from a cost of zero.',
        tags: ['Reports'],
        params: TenantParams,
        query: z.object({ seasonId: z.string().optional(), locationId: z.string().optional() }),
        success: {
            status: 200,
            description: 'The recap.',
            schema: z
                .object({
                    seasonId: z.string().nullable(),
                    /** Null means ALL-TIME, not a missing name. */
                    seasonName: z.string().nullable(),
                    year: z.number().nullable(),
                    totalAreaHa: z.number(),
                    harvestedAreaHa: z.number(),
                    /** GROSS tonnage. */
                    totalYieldTonnes: z.number(),
                    /** Moisture-standardised tonnage. */
                    totalNetTonnesStd: z.number(),
                    unadjustedTonnes: z.number(),
                    /** How many records could be standardised at all. */
                    recordsWithMoisture: z.number(),
                    yieldRecordCount: z.number(),
                    avgYieldTPerHa: z.number().nullable(),
                    /** NULL when no row carried a cost — not a cost of zero. */
                    costPerHa: z.number().nullable(),
                    topFields: z.array(
                        z.object({
                            locationId: z.string(),
                            name: z.string(),
                            yieldTonnes: z.number(),
                            areaHa: z.number().nullable(),
                            tPerHa: z.number().nullable(),
                        }),
                    ),
                    activityCount: z.number(),
                })
                .openapi('SeasonRecap', {
                    description:
                        'A season’s headline figures. GROSS and moisture-standardised tonnage are both reported and are not interchangeable; costPerHa is null when nothing carried a cost, which a client must not render as zero.',
                }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/reports/season-diary',
        operationId: 'generateSeasonDiaryPdf',
        summary: 'Generate the season diary PDF',
        description:
            'POST because generating the document is a job with a body, not a lookup. Returns PDF BYTES with `Content-Disposition` — do not attempt to decode JSON from it.\n\n' +
            '**A season with nothing recorded gets NO document** (#2183, owner ruling ' +
            '2026-10-23): `404 REGISTER_EMPTY_FOR_PERIOD`, the same code the per-block ' +
            'register uses. A location whose own register is empty is skipped rather than ' +
            'contributing a lone cover page.\n\n' +
            'This replaced a fallback that composed up to 25 locations as blank ruled tables ' +
            'so the file was "a usable blank ДНЕВНИК" — which stopped being true once empty ' +
            'sections began to be omitted, because the result was 25 cover pages.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Reports'],
        extraResponses: codedErrorResponses({
            404:
                '- `REGISTER_EMPTY_FOR_PERIOD` — the season recorded nothing. Not a fault; ' +
                'say so rather than showing an error.\n' +
                '- `SEASON_NOT_FOUND` — no such season for this tenant.',
        }),
        params: TenantParams,
        body: z.object({}).passthrough().openapi('SeasonDiaryRequest'),
        success: {
            status: 200,
            description: 'The PDF.',
            content: { 'application/pdf': z.string().openapi({ format: 'binary' }) },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/reports/campaign-diary',
        operationId: 'generateCampaignDiaryPdf',
        summary: 'Generate the whole-farm campaign ДНЕВНИК PDF',
        description:
            'The owner’s «ДНЕВНИК НА СТОПАНСТВОТО» (#2316) — the WHOLE FARM, every recorded '
            + 'activity, one landscape table of nine columns under seven headers. It REPLACES '
            + 'the БАБХ period download; the БАБХ register itself stays per treatment and is '
            + '`/reports/season-diary` and the per-location routes.\n\n'
            + '**A row is an ACTIVITY, not a line.** «Пръскане – 17,05 ха» is one row for one '
            + 'spraying across several parcels — the sum of the parcels actually treated, in '
            + 'ХЕКТАРИ. The per-block register prints one row per parcel line instead.\n\n'
            + '**The campaign is DERIVED from the parameter, not a stored row.** '
            + '`campaign=2024-2025` means 1 Oct 2024 → 30 Sep 2025, bounded in the farm’s own '
            + 'timezone with an EXCLUSIVE upper bound. `Season` can express that window, but '
            + 'production has exactly one Season, it is the sample dataset, and its window is '
            + '1 Mar – 31 Oct — so a picker backed by Season rows would offer one sample '
            + 'season with the wrong dates and an empty list on a tenant with none.\n\n'
            + '**Rows are not capped.** The per-block register caps field SHEETS but '
            + 'deliberately not lines, because a vanished spray is an unrecorded chemical '
            + 'application; a campaign row is the same kind of record. A farm with years of '
            + 'history can therefore request a large document.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Reports'],
        extraResponses: codedErrorResponses({
            400:
                '- a malformed `campaign` — it must be `YYYY-YYYY` with CONSECUTIVE years. '
                + '`2025-2024` and `2024-2026` are both parseable and neither is a campaign.',
            404:
                '- `REGISTER_EMPTY_FOR_PERIOD` — the campaign recorded nothing, or recorded '
                + 'only incomplete work. Not a fault; say so rather than showing an error, and '
                + 'note that a 200 with an empty table would be indistinguishable from a '
                + 'genuinely quiet period.',
        }),
        params: TenantParams,
        query: z.object({
            campaign: z
                .string()
                .openapi({ example: '2024-2025', description: 'The campaign, `YYYY-YYYY`.' }),
        }),
        // NO `body`. This route reads `?campaign=` and never parses one, and
        // `openapi-schema-documents-something` is right to refuse the empty
        // `z.object({}).passthrough()` I first copied from the sibling route:
        // a documented operation with a property-less schema looks COMPLETE to
        // a client, which is worse than being visibly undocumented. An absent
        // body says "there is no body"; an empty one says "send any JSON and
        // we have not told you which".
        success: {
            status: 200,
            description: 'The PDF.',
            content: { 'application/pdf': z.string().openapi({ format: 'binary' }) },
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/reports/spray-records',
        operationId: 'getSprayRecords',
        summary: 'The year’s sprayings in the electronic form of Regulation (EU) 2023/564',
        description:
            'One record for each product on each field in a calendar year, the same lines as the БАБХ diary. '
            + 'The JSON counts them and names those where something the regulation asks for is not recorded: say it, and do not refuse the file for it. '
            + '`format=csv` is the file, one table with Bulgarian headings that opens in Excel. Its start time column is empty: Agrent does not record one.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Reports'],
        extraResponses: codedErrorResponses({
            400: '- `year` is missing or is not a year.',
            404: '- `REGISTER_EMPTY_FOR_PERIOD` — `format=csv` only: no spraying was recorded in the year. Not a fault.',
        }),
        params: TenantParams,
        query: z.object({
            year: z.string().openapi({ example: '2026', description: 'The calendar year, `YYYY`.' }),
            format: z.enum(['csv']).optional(),
        }),
        success: {
            status: 200,
            description: 'The summary, or the file with `format=csv`.',
            content: {
                'application/json': SprayRecordsSummary,
                'text/csv': z.string(),
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/reports/year-on-farm',
        operationId: 'generateYearOnFarmPdf',
        summary: 'Generate the year-on-the-farm PDF',
        description:
            'POST for the same reason as the diary. Returns PDF BYTES. Its Certification section was removed deliberately — it was always empty, and an empty section on a printed record reads as missing data rather than as absent data.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Reports'],
        params: TenantParams,
        body: z.object({}).passthrough().openapi('YearOnFarmRequest'),
        success: {
            status: 200,
            description: 'The PDF.',
            content: { 'application/pdf': z.string().openapi({ format: 'binary' }) },
        },
    });
}
