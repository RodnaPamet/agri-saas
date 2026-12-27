/**
 * Parcel history — the archive of what a parcel grew and what was done to it.
 *
 * Documented because two things about it are not visible from the response
 * shape and would be got wrong by anyone reading only the JSON:
 *
 *  1. `year` is the HARVEST year and is NOT derived from `sownAt`. An
 *     autumn-sown crop is drilled in the preceding calendar year.
 *  2. weeds go up as ONE list and come back as TWO. The server decides which
 *     entries are catalogue binomials; a client cannot choose the column.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op } from './helpers';
// The SAME component `/tasks` serves, not a second spelling of a task row.
// agrent-ios decodes this route with the same decoder it uses there, so a
// parallel schema that drifted by one field would break the phone with both
// sides individually correct.
import { TaskListItemDTOSchema } from '@/lib/dto/task.dto';
// The REQUEST bodies come from the schema layer the routes actually validate
// with, not from copies written here. This module used to hand-write them, so
// the documented body and the enforced one were two objects that merely
// happened to agree — and the sync hook could not have caught a drift, because
// it compares the generated file to THIS module rather than to the validator.
import {
    AddParcelCommentSchema,
    CreateCropSeasonSchema,
    CreateSoilAnalysisSchema,
    SoilAnalysisSchema,
    UpdateSoilAnalysisSchema,
    CreateWeedObservationSchema,
    UpdateCropSeasonSchema,
    UpdateWeedObservationSchema,
} from '@/app-layer/schemas/parcel-history.schemas';
// DERIVED from the Prisma enum rather than respelled — this list was
// hand-written in three places before `catalog.schemas.ts` owned it.
import { ItemCategorySchema } from '@/app-layer/schemas/catalog.schemas';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const ParcelParams = TenantParams.extend({
    parcelId: z.string().openapi({ param: { name: 'parcelId', in: 'path' } }),
});

const ParcelCommentParams = ParcelParams.extend({
    commentId: z.string().openapi({ param: { name: 'commentId', in: 'path' } }),
});

const CropSeason = z
    .object({
        id: z.string(),
        year: z.number().int(),
        cropType: z.string(),
        sownAt: z.string().datetime().nullable(),
        harvestedAt: z.string().datetime().nullable(),
        notes: z.string().nullable(),
        yieldKgPerDca: z.string().nullable().openapi({
            description:
                'What this parcel yielded that year, in **kilograms per decare**, as a '
                + 'STRING — the column is `Decimal(10,2)` and the wire carries the exact '
                + 'value, where a float would round. Null when not recorded.\n\n'
                + '**This is NOT `YieldRecord` and must not be summed into one.** '
                + '`YieldRecord` is the production record: gross mass in metric TONNES, '
                + 'scoped to a Location (блок), carrying an idempotency key, reconciled '
                + 'against inventory, and summed by the net-worth and portfolio rollups. '
                + 'This is a history note at PARCEL granularity — the farmer\u2019s own '
                + 'memory of what came off each field. The two are deliberately NOT '
                + 'reconciled: a farm may record 10 t off a block and per-parcel rates that '
                + 'do not multiply back to it, because one is a weighbridge figure and the '
                + 'other is a recollection. No rollup reads this and no financial total '
                + 'includes it.\n\n'
                + '**Per DECARE, while `Parcel.areaHa` is in HECTARES** — 1 ha = 10 дка. '
                + 'Stored as a RATE rather than a total so it is invariant to '
                + 're-measurement: a corrected area would make a stored total silently '
                + 'imply a different rate, changing the figure\u2019s meaning with nobody '
                + 'editing it.',
        }),
    })
    .openapi('ParcelCropSeason', {
        description:
            '`year` is the HARVEST year. Do not derive it from `sownAt`: wheat sown in ' +
            'October 2025 is the 2026 harvest, so deriving would misfile most autumn ' +
            'cropping by one year. `sownAt` is optional — a back-filled season is often ' +
            'remembered without the drilling date.',
    });

const HistoryOperation = z
    .object({
        id: z.string(),
        taskId: z.string(),
        operationType: z.string().nullable(),
        /**
         * EMPTY STRING when the source relation is absent, never null.
         *
         * `title`, `productName` and `doseUnit` are read through optional
         * relations and collapsed with `?? ''` at the boundary, so an empty
         * value means "not recorded" and NEVER "unknown". Render nothing
         * rather than a placeholder, and filter empties out of any
         * concatenation — an absent unit otherwise leaves a trailing space
         * that is invisible in a diff and visible in a right-aligned column.
         *
         * No schema can express this: `type: string` is all it can say, which
         * is why it is written here.
         */
        title: z.string(),
        completedAt: z.string().datetime().nullable(),
        productName: z.string(),
        /**
         * What was applied, from the ITEM rather than from the label.
         * `operationType` cannot answer this — caller-settable, four values of
         * which only two carry the derivation, and null on a third of the
         * operation lines in production.
         */
        productCategory: ItemCategorySchema.nullable(),
        doseValue: z.string(),
        doseUnit: z.string(),
        targetNote: z.string().nullable(),
    })
    .openapi('ParcelHistoryOperation', {
        description:
            'A COMPLETED field-operation line for this parcel — the same rows that record ' +
            'a spray or fertiliser application, which is why "linked completed tasks" and ' +
            '"what was applied" are one list and not two. Pending lines are absent: a plan ' +
            'is not history. `doseValue` is a decimal STRING; parsing it as a float rounds ' +
            'the dose.' +
            '\n\n`title`, `productName` and `doseUnit` are EMPTY STRINGS when their source relation is absent, never null — empty means "not recorded", never "unknown". Filter them out of any concatenation rather than rendering a placeholder.',
    });

const WeedObservation = z
    .object({
        id: z.string(),
        observedAt: z.string().datetime(),
        /**
         * CATALOGUE values only — the server matched these against its own
         * vocabulary, so a client may rely on the set and offer it in a picker.
         *
         * The enum is HERE and deliberately NOT on the write field. `weeds` on
         * the request accepts catalogue values AND free text in one array, and
         * the server splits them; constraining that side would forbid the free
         * text the split exists to handle, which is the feature rather than a
         * loophole.
         */
        weedKeys: z.array(
            z.enum([
                'Sorghum halepense',
                'Echinochloa crus-galli',
                'Setaria viridis',
                'Avena fatua',
                'Cynodon dactylon',
                'Cirsium arvense',
                'Convolvulus arvensis',
                'Chenopodium album',
                'Amaranthus retroflexus',
                'Sinapis arvensis',
                'Raphanus raphanistrum',
                'Papaver rhoeas',
                'Galium aparine',
            ]),
        ),
        otherWeeds: z.array(z.string()),
        notes: z.string().nullable(),
    })
    .openapi('ParcelWeedObservation', {
        description:
            '`weedKeys` are catalogue Latin binomials and are the reportable half — group ' +
            'and count on these. `otherWeeds` is free text for a species the catalogue ' +
            'does not carry. Render them together; never merge them in storage.',
    });

const ParcelHistory = z
    .object({
        parcel: z.object({
            id: z.string(),
            name: z.string(),
            displayName: z.string().nullable().openapi({ description: 'The farmer\'s own nickname for the parcel (#3169), or null. Show it in place of `name` when set; the ДНЕВНИК never prints it — it keeps `name` (Поле №) and `cadastralId` (Имот №).' }),
            cropType: z.string().nullable(),
        }),
        cropSeasons: z.array(CropSeason),
        operations: z.array(HistoryOperation),
        weedObservations: z.array(WeedObservation),
        /** «Почвен анализ»: laboratory reports, the newest sample first. */
        soilAnalyses: z.array(SoilAnalysisSchema),
        /**
         * Opaque position of the next OLDER page, PER LIST. Null means that
         * list has nothing older — which is per-list, so two of the three can
         * be null while the third still pages.
         */
        cropSeasonsCursor: z.string().nullable(),
        operationsCursor: z.string().nullable(),
        weedObservationsCursor: z.string().nullable(),
        soilAnalysesCursor: z.string().nullable(),
    })
    .openapi('ParcelHistory');

export function registerParcelHistoryPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/history',
        operationId: 'getParcelHistory',
        summary: 'What a parcel has grown, and what was done to it',
        description:
            'One request for the whole archive: authored crop seasons, COMPLETED field ' +
            'operations, and weed observations, each newest-first.\n\n' +
            '`parcel.cropType` is the CURRENT crop and is a single overwritten field — it ' +
            'carries no year and no history, which is the reason `cropSeasons` exists. Do ' +
            'not infer this year from it and the rest from the archive; the archive is the ' +
            'record.\n\n' +
            'ETagged: a parcel grows one crop a season but the screen is revisited often. ' +
            'The tag is derived from the BODY, so each page validates separately and a ' +
            'cached first page is never served for a second.\n\n' +
            '**Three lists, three cursors.** The sections have three different sort keys — ' +
            'harvest YEAR, completion date, observation date — so there is no single ' +
            'position to page from. Each list carries its own `…Cursor`, null when that ' +
            'list has no older rows, and you page each independently: a parcel with 200 ' +
            'operations and 3 crop seasons returns a cursor for the operations only.\n\n' +
            '**Each list defaults to 100 rows** and `limit` applies PER LIST, so a client ' +
            'knows whether a first page can even be partial before it decides to offer a ' +
            '"load older" control at all.\n\n' +
            '**A stale or malformed cursor RESTARTS that list — and it does so with a 200.** ' +
            'That is deliberate server-side: a 400 over yesterday\'s cursor would strand a ' +
            'screen for no gain. But it means the failure arrives as a VALID BODY holding the ' +
            'NEWEST rows, so a client that appends a page blindly gets an infinite list with ' +
            'nothing erroring — page one arrives, its cursor goes back, page one arrives — and ' +
            'a farmer sees one spray recorded forty times and concludes the app is lying about ' +
            'his own field. Deduplicate each append by `id`, and treat a page that adds nothing ' +
            'new as the end of that list. The same rule covers a genuinely empty page, which is ' +
            'why a client does not need to tell the two apart.\n\n' +
            '**A cursor is not a "has more" flag.** It names the last row of the page just sent, ' +
            'so a list whose length divides exactly by the page size returns a cursor for a page ' +
            'that turns out empty. Decide "exhausted" from what ARRIVED, never from the presence ' +
            'of a cursor.\n\n' +
            '**Cursors are opaque: pass them back verbatim and do not parse them.** They ' +
            'happen to be base64url of `<sortKey>|<rowId>`, which is stated so nobody ' +
            'believes a cursor keeps ids out of the URL — it does not, it encodes one. But ' +
            'the encoding is not a contract: `cropSeasonsCursor` keys on an integer YEAR ' +
            'while the other two key on timestamps, and a client that parsed and rebuilt ' +
            'one would paginate on a value the ORDER BY does not use. That skips rows ' +
            'silently, which reads as a short archive rather than an error — and a short ' +
            'archive looks exactly like a young farm.',
        tags: ['Parcel history'],
        params: ParcelParams,
        query: z.object({
            limit: z.coerce.number().int().min(1).max(100).optional().openapi({
                param: { name: 'limit', in: 'query' },
                description: 'Page size PER LIST, 1-100. Above the cap it is clamped, not rejected.',
            }),
            seasonsBefore: z.string().optional().openapi({
                param: { name: 'seasonsBefore', in: 'query' },
                description: 'From a previous response\'s `cropSeasonsCursor`.',
            }),
            operationsBefore: z.string().optional().openapi({
                param: { name: 'operationsBefore', in: 'query' },
                description: 'From a previous response\'s `operationsCursor`.',
            }),
            weedsBefore: z.string().optional().openapi({
                param: { name: 'weedsBefore', in: 'query' },
                description: 'From a previous response\'s `weedObservationsCursor`. A stale or ' +
                    'malformed cursor RESTARTS that list rather than erroring.',
            }),
            soilBefore: z.string().optional().openapi({
                param: { name: 'soilBefore', in: 'query' },
                description: 'From a previous response\'s `soilAnalysesCursor`.',
            }),
        }),
        success: { status: 200, description: 'The parcel archive.', schema: ParcelHistory },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/crop-seasons',
        operationId: 'createParcelCropSeason',
        createsOnce: true,
        summary: 'Record what this parcel grew in a harvest year',
        description:
            'Back-fillable on purpose — years long before the farm started using this ' +
            'system are accepted, because an archive whose earliest entry is today is not ' +
            'an archive.\n\n' +
            '`cropType` is NOT validated against the crop catalogue. Live data already ' +
            'holds values outside it, and refusing them would make the farm\'s own history ' +
            'un-recordable. Offer the catalogue in the picker; accept what they grew.\n\n' +
            'A parcel may hold more than one season in a year — a catch crop after an early ' +
            'harvest is ordinary practice, so this is not refused as a duplicate.',
        tags: ['Parcel history'],
        params: ParcelParams,
        body: CreateCropSeasonSchema,
        success: {
            status: 201,
            description: 'Recorded.',
            schema: z.object({ id: z.string() }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/crop-seasons/{seasonId}',
        operationId: 'deleteParcelCropSeason',
        summary: 'Remove a crop season',
        description:
            'Soft delete — the row is retained like every other agronomic record, so ids ' +
            'are never reused.\n\n' +
            'Deleting one that is ALREADY gone returns **404 `CROP_SEASON_NOT_FOUND`**, not a quiet ' +
            'success. A retried delete is therefore a 404, and a client should treat that ' +
            'as the end state it wanted rather than as an error.',
        tags: ['Parcel history'],
        params: ParcelParams.extend({
            seasonId: z.string().openapi({ param: { name: 'seasonId', in: 'path' } }),
        }),
        success: { status: 200, description: 'Removed.', schema: z.object({ ok: z.boolean() }) },
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/crop-seasons/{seasonId}',
        operationId: 'updateParcelCropSeason',
        summary: 'Correct a crop season',
        description:
            'Correct a season in place (#541).\n\n' + 'Partial: a field OMITTED leaves the stored value alone, an explicit `null` clears a nullable one. Send only what changed.\n\n**The required fields refuse `null`.** They are optional-but-not-nullable in the schema, so `null` is a `VALIDATION_ERROR` rather than a silent clear of a column that cannot be empty.\n\n**A body that changes nothing is refused** with **400 `NO_FIELDS_TO_UPDATE`** rather than answering 200. A no-op success would hide a client bug AND write an audit entry claiming an edit that did not happen.\n\n**The edit is AUDITED.** `UPDATE` with `changedFields`, because this is an agronomic record that feeds the БАБХ register and a correction that left no trace of the previous value would be worse than no correction. Owner ruling 2026-11-06, choosing a tracked edit over a silent one.\n\n`parcelId` is NOT in the body and cannot be changed: moving a record to another parcel is not a correction, it is a delete here and a create there, and it would leave the receiving parcel with a row nobody recorded against it.\n\n' +
            'A season that is already soft-deleted answers **404 `CROP_SEASON_NOT_FOUND`** — the ' +
            'same code the delete uses, because a tombstone is not editable.',
        tags: ['Parcel history'],
        params: ParcelParams.extend({
            seasonId: z.string().openapi({ param: { name: 'seasonId', in: 'path' } }),
        }),
        body: UpdateCropSeasonSchema,
        success: { status: 200, description: 'Corrected.', schema: z.object({ id: z.string() }) },
        extraResponses: {
            400: {
                description:
                    '`NO_FIELDS_TO_UPDATE` — the body changed nothing. `CROP_TYPE_INVALID` — an ' +
                    'empty or over-long crop. `YIELD_OUT_OF_RANGE` — a yield outside 0-100000 ' +
                    'kg/дка, with the ceiling in `params.max`; a NEGATIVE one is refused rather ' +
                    'than clamped, because a negative yield is a mis-keyed figure and clamping ' +
                    'it to zero would record a crop failure nobody reported. ' +
                    '`VALIDATION_ERROR` — a `null` on a required field, or a non-numeric yield.',
            },
            404: { description: '`CROP_SEASON_NOT_FOUND`' },
        },
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/weed-observations/{observationId}',
        operationId: 'updateParcelWeedObservation',
        summary: 'Correct a weed observation',
        description:
            'Correct an observation in place (#541).\n\n' + 'Partial: a field OMITTED leaves the stored value alone, an explicit `null` clears a nullable one. Send only what changed.\n\n**The required fields refuse `null`.** They are optional-but-not-nullable in the schema, so `null` is a `VALIDATION_ERROR` rather than a silent clear of a column that cannot be empty.\n\n**A body that changes nothing is refused** with **400 `NO_FIELDS_TO_UPDATE`** rather than answering 200. A no-op success would hide a client bug AND write an audit entry claiming an edit that did not happen.\n\n**The edit is AUDITED.** `UPDATE` with `changedFields`, because this is an agronomic record that feeds the БАБХ register and a correction that left no trace of the previous value would be worse than no correction. Owner ruling 2026-11-06, choosing a tracked edit over a silent one.\n\n`parcelId` is NOT in the body and cannot be changed: moving a record to another parcel is not a correction, it is a delete here and a create there, and it would leave the receiving parcel with a row nobody recorded against it.\n\n' +
            '**`weeds` replaces the list WHOLE and cannot empty it.** The server re-partitions ' +
            'it into catalogue keys and free text, so both stored halves move together — ' +
            'updating one without the other would leave a row whose two columns came from ' +
            'different submissions. An empty list is **400 `WEEDS_REQUIRED`**, the same as on ' +
            'create: an emptied observation would assert that somebody looked at a parcel and ' +
            'found nothing, which is a different agronomic claim. DELETE is the remedy for an ' +
            'observation that should not exist, and it leaves a tombstone.\n\n' +
            'The create path\u2019s idempotency key is untouched by an edit: it identifies the ' +
            'SUBMISSION that made the row, not the row\u2019s current contents.',
        tags: ['Parcel history'],
        params: ParcelParams.extend({
            observationId: z.string().openapi({ param: { name: 'observationId', in: 'path' } }),
        }),
        body: UpdateWeedObservationSchema,
        success: { status: 200, description: 'Corrected.', schema: z.object({ id: z.string() }) },
        extraResponses: {
            400: {
                description:
                    '`NO_FIELDS_TO_UPDATE` — the body changed nothing. `WEEDS_REQUIRED` — an ' +
                    'empty `weeds` list. `VALIDATION_ERROR` — a `null` on a required field.',
            },
            404: { description: '`WEED_OBSERVATION_NOT_FOUND`' },
        },
    });

    const soilRefusals = {
        400: {
            description:
                '`SOIL_ANALYSIS_EMPTY`: no measured value. `SOIL_VALUE_OUT_OF_RANGE`: `params.field`, `min`, `max`. '
                + '`SOIL_UNIT_REQUIRED`: phosphorus or potassium without its unit, named in `params.field`. '
                + '`SOIL_DEPTH_INVALID`: one end only, or upside down. `SOIL_DAY_IN_FUTURE`. `NOTES_TOO_LONG`. '
                + '`NO_FIELDS_TO_UPDATE`: a correction that changes nothing.',
        },
        404: { description: '`PARCEL_NOT_FOUND` · `SOIL_ANALYSIS_NOT_FOUND`' },
    };
    const SoilParams = ParcelParams.extend({
        analysisId: z.string().openapi({ param: { name: 'analysisId', in: 'path' } }),
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/soil-analyses',
        operationId: 'createParcelSoilAnalysis',
        createsOnce: true,
        summary: 'Record a laboratory\'s soil report',
        description:
            'What the report says, each figure in the unit it gives: nothing is converted. Leave out what was not '
            + 'measured. The depth is from and to, or neither.',
        tags: ['Parcel history'],
        params: ParcelParams,
        body: CreateSoilAnalysisSchema,
        success: { status: 201, description: 'Recorded.', schema: SoilAnalysisSchema },
        extraResponses: soilRefusals,
    });
    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/soil-analyses/{analysisId}',
        operationId: 'updateParcelSoilAnalysis',
        summary: 'Correct a soil analysis',
        description: 'A field left out keeps its value and `null` empties it. The result is checked as a whole.',
        tags: ['Parcel history'],
        params: SoilParams,
        body: UpdateSoilAnalysisSchema,
        success: { status: 200, description: 'Corrected.', schema: SoilAnalysisSchema },
        extraResponses: soilRefusals,
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/soil-analyses/{analysisId}',
        operationId: 'deleteParcelSoilAnalysis',
        summary: 'Remove a soil analysis',
        description: 'The row is kept and no read shows it. One that is already gone is a 404.',
        tags: ['Parcel history'],
        params: SoilParams,
        success: { status: 200, description: 'Removed.', schema: z.object({ ok: z.boolean() }) },
        extraResponses: { 404: soilRefusals[404] },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/weed-observations',
        operationId: 'createParcelWeedObservation',
        summary: 'Record which weeds were identified in this parcel',
        description:
            'Send ONE `weeds` list mixing catalogue binomials and free text. The SERVER ' +
            'splits it — entries matching the weed catalogue become `weedKeys`, the rest ' +
            'become `otherWeeds`. A client cannot choose which column a value lands in, ' +
            'which is what keeps `weedKeys` reportable across years.\n\n' +
            'Duplicates collapse. An observation resolving to nothing is refused.',
        tags: ['Parcel history'],
        params: ParcelParams,
        body: CreateWeedObservationSchema,
        success: {
            status: 201,
            description: 'Recorded.',
            schema: z.object({ id: z.string() }),
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/weed-observations/{observationId}',
        operationId: 'deleteParcelWeedObservation',
        summary: 'Remove a weed observation',
        description:
            'Soft delete — the row is retained, so ids are never reused.\n\n' +
            'Deleting one that is ALREADY gone returns **404 `WEED_OBSERVATION_NOT_FOUND`**, ' +
            'not a quiet success. A retried delete is therefore a 404, and a client should ' +
            'treat that as the end state it wanted rather than as an error.',
        tags: ['Parcel history'],
        params: ParcelParams.extend({
            observationId: z.string().openapi({ param: { name: 'observationId', in: 'path' } }),
        }),
        success: { status: 200, description: 'Removed.', schema: z.object({ ok: z.boolean() }) },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/tasks',
        operationId: 'listParcelTasks',
        summary: 'Every task that touches this parcel',
        description:
            'What «Карта» → a parcel shows beneath its risk: the parcel\'s whole task '
            + 'history, newest first, in the same row shape as `/tasks`.\n\n'
            + '**Use this rather than `GET /tasks?linkedEntityType=PARCEL`.** That filter '
            + 'returns the scouting and hand-made tasks and silently OMITS every planned spray '
            + 'and fertilising, because a field operation reaches its parcels through its '
            + 'operation lines rather than through a `PARCEL` task link. The answer looks '
            + 'complete and is missing most of what was done to the field. This operation '
            + 'unions both sources and deduplicates by task id.\n\n'
            + '**Every status is returned, terminal ones included.** The current/archive split '
            + 'is the client\'s: `RESOLVED` / `CLOSED` / `CANCELED` are archive, the rest are '
            + 'current. That grouping is deliberately NOT server-side — the status enum is '
            + 'already the contract, so a server-side split would freeze a UI decision behind '
            + 'a deploy.\n\n'
            + '**`truncated` means the list is a PREFIX of the history**, from either of two '
            + 'caps: the rendered page, or the upstream id read on a parcel with an extreme '
            + 'number of jobs. Read it — a cut history that does not say so is '
            + 'indistinguishable from a complete one.\n\n'
            + 'Ordered `createdAt` descending, with `id` as a tie-break so the order is TOTAL: '
            + 'a treatment writes several tasks in the same millisecond, and an unstable order '
            + 'would make the truncation boundary move between requests.\n\n'
            + 'There is no `limit` or cursor, deliberately: one shape, so a client needs one '
            + 'branch. The parcel id is a path segment rather than a query parameter because '
            + 'iOS writes the full URL including the query to the device log.\n\n'
            + 'NOT cached server-side, unlike `/tasks` — a farmer opens this right after '
            + 'recording work on the field, and the id union depends on `OperationParcel`, '
            + 'which writes no `Task` row and so would not invalidate a task-keyed cache.',
        tags: ['Parcel history', 'Tasks'],
        params: ParcelParams,
        success: {
            status: 200,
            description:
                'The parcel\'s tasks, newest first. `mayDelete` is per-caller and always '
                + 'computed here — read `mayDelete === false`, never `!mayDelete`.',
            schema: z
                .object({
                    rows: z.array(TaskListItemDTOSchema),
                    truncated: z.boolean(),
                })
                .openapi('ParcelTasksResponse'),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/comments',
        operationId: 'listParcelComments',
        summary: 'A parcel’s comments and closing notes',
        description:
            'The history under «Карта» → a parcel: every task comment and every closing '
            + 'note on the tasks that touched this parcel, newest first, in ONE read.\n\n'
            + 'Over the same task set as `listParcelTasks` — both resolve it the same way — so '
            + 'the history and the task list on one screen cannot disagree about which tasks '
            + 'touched the parcel.\n\n'
            + '**THREE kinds in one list.** `COMMENT` is a task comment; `RESOLUTION` is the '
            + 'note left when the task was closed; `PARCEL` is a note about the FIELD ITSELF, '
            + 'tied to no task (owner ruling 2026-11-06) — a farmer recording that the north '
            + 'corner floods is describing the land, not a job. They are merged server-side '
            + 'because the screen is one chronological history, and a client assembling it '
            + 'from three lists would have to re-derive an ordering the server already '
            + 'knows.\n\n'
            + '**On a `PARCEL` row, `taskId`, `taskKey` and `taskTitle` are ALL null.** That '
            + 'is the kind\u2019s meaning rather than missing data, which is why they are null '
            + 'and not empty strings — an empty `taskKey` would render as a task whose key '
            + 'nobody set. A `PARCEL` row is also NOT filtered by the task set: a parcel with '
            + 'no tasks at all still has its notes.\n\n'
            + '`createdAt` is ONE field for both kinds — the comment’s own time, or the task’s '
            + 'close time for a resolution — so a client sorts and renders a single key.\n\n'
            + '`createdBy` is **null on a RESOLUTION**, and that is a statement about the data '
            + 'rather than a gap: `Task.resolution` is a column with no author, so naming the '
            + 'assignee or the last status-changer would attribute the note to somebody the row '
            + 'does not identify.\n\n'
            + '`truncated` has the same two causes as `listParcelTasks`: this page’s cap, or the '
            + 'upstream task-id read on a parcel with an extreme number of jobs. Either means '
            + 'the history is a PREFIX — do not infer completeness from the row count.\n\n'
            + 'Ordered newest first on a TOTAL key (`createdAt`, then `id`): a treatment can '
            + 'close several tasks in the same millisecond, and an unstable order would move the '
            + 'truncation boundary between identical requests.\n\n'
            + 'No query string, deliberately — the parcel id is a path segment because iOS '
            + 'writes the full URL including the query to the device log.',
        tags: ['Parcel history', 'Tasks'],
        params: ParcelParams,
        success: {
            status: 200,
            description: 'The parcel’s history, newest first.',
            schema: z
                .object({
                    rows: z.array(
                        z
                            .object({
                                id: z.string().openapi({
                                    description:
                                        'Stable across refreshes so a client can key a list on '
                                        + 'it: the comment’s own id for `COMMENT`, and '
                                        + '`resolution:<taskId>` for `RESOLUTION`, which has no '
                                        + 'row of its own to borrow an id from.',
                                }),
                                taskId: z.string().nullable().openapi({
                                    description:
                                        'Null on a `PARCEL` row, which belongs to no task.',
                                }),
                                taskKey: z.string().nullable().openapi({
                                    description:
                                        'Nullable because `Task.key` is. Not coerced to a '
                                        + 'placeholder — an invented key would be '
                                        + 'indistinguishable from a real one.',
                                }),
                                taskTitle: z.string().nullable(),
                                kind: z.enum(['COMMENT', 'RESOLUTION', 'PARCEL']),
                                body: z.string(),
                                createdAt: z.string().openapi({
                                    format: 'date-time',
                                    description:
                                        'ISO 8601. ONE field for both kinds — the comment’s own '
                                        + 'time, or the task’s close time for a `RESOLUTION` — so '
                                        + 'a client sorts and renders a single key. A resolution '
                                        + 'on a task closed without a terminal status falls back '
                                        + 'to the task’s `updatedAt`, because a closing note with '
                                        + 'an approximate time is worth more than a dropped row.',
                                }),
                                createdByUserId: z.string().nullable(),
                                createdBy: z
                                    .object({
                                        id: z.string(),
                                        name: z.string().nullable(),
                                        email: z.string(),
                                    })
                                    .nullable()
                                    .openapi({
                                        description:
                                            'The same shape `GET /tasks/{taskId}/comments` '
                                            + 'sends, so a client decodes both with one '
                                            + 'decoder. Null on a `RESOLUTION`.',
                                    }),
                            })
                            .openapi('ParcelCommentRow'),
                    ),
                    truncated: z.boolean(),
                })
                .openapi('ParcelCommentsResponse'),
        },
        extraResponses: {
            ...codedErrorResponses({
                404: '`PARCEL_NOT_FOUND` — no such parcel in this farm. A parcel that EXISTS '
                    + 'with nothing recorded answers `200` with an empty `rows`, so an untouched '
                    + 'field is distinguishable from a wrong id.',
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/comments',
        operationId: 'addParcelComment',
        summary: 'Add a note about this parcel',
        description:
            'A note about the FIELD ITSELF, tied to no task (owner ruling 2026-11-06). It comes '
            + 'back from the GET above as `kind: \'PARCEL\'`, with `taskId`, `taskKey` and '
            + '`taskTitle` all null.\n\n'
            + '**Honours `Idempotency-Key`.** Send one, minted BEFORE the first attempt and reused '
            + 'on every retry of the same note. A note typed in a field is replayed from the '
            + 'outbox with its item id as the key, so a re-send over flaky rural LTE returns the '
            + 'ORIGINAL note rather than posting it twice.\n\n'
            + '`body` is sanitised server-side and **encrypted at rest**, like a task comment. '
            + 'Sanitising happens BEFORE the blank check, because the sanitiser trims — a body of '
            + 'three spaces is `PARCEL_COMMENT_EMPTY` rather than a stored empty string.\n\n'
            + 'There is **no edit**, matching every other comment surface here. There IS a '
            + 'delete \u2014 see `DELETE .../comments/{commentId}` below \u2014 which makes this the '
            + 'first removable comment on the API; task comments remain permanent.',
        tags: ['Parcel history', 'Tasks'],
        params: ParcelParams,
        body: AddParcelCommentSchema,
        success: {
            status: 201,
            description: 'Created. Returns the note\u2019s id.',
            schema: z.object({ id: z.string() }),
        },
        extraResponses: {
            400: {
                description:
                    '`PARCEL_COMMENT_EMPTY` — blank after trimming. '
                    + '`PARCEL_COMMENT_TOO_LONG` — over the cap, which is in `params.max`.',
            },
            404: { description: '`PARCEL_NOT_FOUND`' },
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/agro/parcels/{parcelId}/comments/{commentId}',
        operationId: 'deleteParcelComment',
        summary: 'Remove a note about this parcel',
        description:
            'Removes a note \u2014 the **author**, or a farm **ADMIN/OWNER** (owner ruling '
            + '2026-11-06). Permission to post a note is "not READER"; permission to remove '
            + 'SOMEBODY ELSE\u2019S is `admin`.\n\n'
            + '**Soft.** The row is retained with a `deletedAt` and simply stops appearing in the '
            + 'GET above, so a client needs no reconciliation beyond a refresh, and the '
            + '`PARCEL_COMMENT_DELETED` audit entry still points at a row that exists.\n\n'
            + '**Every refusal is the same contentless 404.** Missing, already deleted, a note on '
            + 'a different parcel, or another member\u2019s note with a non-admin caller all answer '
            + 'an identical `PARCEL_COMMENT_NOT_FOUND`. Telling those apart would confirm that a '
            + 'note exists at an id the caller may not read.\n\n'
            + 'Answers `{ ok: true }` at 200 rather than a 204, matching the two sibling '
            + 'sub-resources on this path (`crop-seasons/{seasonId}`, '
            + '`weed-observations/{observationId}`). There is no PATCH: a note is not editable.',
        tags: ['Parcel history', 'Tasks'],
        params: ParcelCommentParams,
        success: {
            status: 200,
            description: 'Removed.',
            schema: z.object({ ok: z.boolean() }),
        },
        extraResponses: {
            404: {
                description:
                    '`PARCEL_COMMENT_NOT_FOUND` — missing, already removed, not this '
                    + 'parcel\u2019s, or not yours and you are not an admin. Deliberately one code.',
            },
        },
    });
}
