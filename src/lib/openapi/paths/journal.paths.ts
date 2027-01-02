/**
 * Journal — the БАБХ ДНЕВНИК entries, and the first surface a native client
 * consumes.
 *
 * Documented first for that reason: a second client is being written against
 * these routes now, and the four things most likely to be reproduced as bugs
 * are all here — the `Idempotency-Key` contract (#924), the `If-Match`
 * optimistic lock (#919/#920), the 409 body's nesting, and the fact that a
 * 409 is a conflict to resolve rather than a success (#921/#922).
 */
import { z } from '@/lib/openapi/zod';
import { RegisterCheckQuerySchema } from '@/app-layer/schemas/register-check.schemas';
import { WaitingPeriodQuerySchema } from '@/app-layer/schemas/waiting-period.schemas';
import { RECORD_STOCK_STATUSES } from '@/lib/inventory/record-stock';
import { TREATMENT_KINDS } from '@/lib/operations/treatment-kind';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import {
    CreateLogEntrySchema,
    UpdateLogEntrySchema,
    RecordDiaryTreatmentSchema,
    RecordFarmActivitySchema,
    CorrectFarmActivitySchema,
    CorrectDiaryTreatmentSchema,
    FarmRecordDriveExportResultSchema,
} from '@/lib/schemas';
import { ApiErrorResponseSchema } from '@/lib/dto/common';
import {
    DRIVE_EXPORT_REFUSALS,
    UPLOAD_BODY_LIMIT_413,
    UPLOAD_LENGTH_REQUIRED_411,
    UPLOAD_SERVER_BUSY_503,
    codedErrorResponses,
    op,
    EXPORT_SWITCH_NOTE,
} from './helpers';

// ZodObjects, because that is what the generator reads to build inline
// parameters — see the note on OperationInput.params.
const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const EntryParams = TenantParams.extend({
    id: z.string().openapi({ param: { name: 'id', in: 'path' } }),
});

/**
 * The success shape is deliberately loose (`passthrough`) rather than absent.
 *
 * There is no LogEntry response DTO yet — only the two request components — so
 * a precise schema would have to be invented here, away from the usecase that
 * owns the shape, and would drift the moment a field changed. An honest
 * "an object with these known fields, plus more" beats either a lie or a
 * blank, and tightening it later is additive.
 */
/**
 * The fields shared by the plain row and the folded one, as a SHAPE rather
 * than a schema.
 *
 * Two schemas are built from this literal instead of one extending the other,
 * and that is forced by what `.extend()` on a REGISTERED schema emits:
 * `allOf: [{ $ref: LogEntry }, { treatment }]`. A reader that does not resolve
 * `allOf` then sees a row with no `id`, `type` or `status` at all — the
 * repo's own breaking-change gate reported exactly that, 38 properties
 * "removed" across the shapes, and a client codegen would make the same
 * mistake. Sharing the shape keeps both schemas flat and self-contained while
 * still having one place to change a field.
 */
const logEntryShape = {
    id: z.string(),
    type: z.string(),
    status: z.string(),
    title: z.string().nullable().optional(),
    occurredAt: z.string().datetime().nullable().optional(),
    version: z.number().int().optional(),
};

const LogEntryLike = z.object(logEntryShape).passthrough().openapi('LogEntry');

const StockUnit = z.object({ key: z.string(), symbol: z.string() });

const recordStockShape = z
    .object({
        status: z.enum(RECORD_STOCK_STATUSES).openapi({
            description:
                'One word for the whole record; when its parcels differ, the one that needs attention first. '
                + '`DEDUCTED`: taken off the store. `SHORT`: taken off, and the product is below zero now. '
                + '`NO_STOCK`: the product was never delivered. `UNIT_MISMATCH`: the dose cannot be turned into the '
                + 'unit of the store. `NO_QUANTITY`: no dose or no area. `FAILED`: the store refused; the next change '
                + 'of the record repairs it. `BEFORE_START`: before the farm\u2019s first day of deducting. '
                + '`DIARY_OFF`, `MODULE_OFF`: the farm does not deduct; say nothing.',
        }),
        used: z.object({ quantity: z.number(), unit: StockUnit }).nullable().openapi({
            description: 'What is off the store for this record now. Null when nothing is.',
        }),
        lots: z.array(
            z.object({
                lotId: z.string(),
                lotCode: z.string(),
                quantity: z.number(),
                unit: StockUnit,
                priced: z.boolean().openapi({
                    description: 'False while the delivery has no price, and so the use has no cost.',
                }),
            }),
        ),
        shortBy: z.number().nullable().openapi({
            description:
                'With `SHORT`: how far below zero the product is NOW, in the unit of `used`, whichever records caused '
                + 'it. A delivery typed later clears it.',
        }),
    })
    .nullable()
    .openapi({ description: 'What the store did for this record. Null when it has no part in it.' });

/** Shared by every operation that deletes journal entries. */
const HARVEST_STAYS_409 =
    'Stock moves back when an entry goes: what it used returns to its lot, and a harvest leaves the store. A harvest whose lot has given something out (used, sold, blended, or taken off in a correction and not put back), or that the farm has counted since, stays, because a recall starts from that lot. Nothing is written, and retrying changes nothing.\n\n'
    + '- `JOURNAL_HARVEST_HAS_LOT` — the lot is `details.lotId`. Withdraw that harvest instead: `POST /inventory/lots/{lotId}/withdraw`.\n'
    + '- `JOURNAL_HARVEST_WITHDRAWN` — that harvest is withdrawn already (`details.lotId`). The entry stays as the record of the lot; there is nothing more to do.';

const LogEntryDetail = z
    .object({
        ...logEntryShape,
        harvestLot: z
            .object({ id: z.string(), lotCode: z.string(), withdrawnAt: z.string().datetime().nullable() })
            .nullable()
            .optional()
            .openapi({
                description:
                    'The stock lot this entry\u2019s harvest made; null when it made none. When it is null, or withdrawn (`withdrawnAt`), a DONE harvest may still be put in stock with `harvest` on the update. Absent from servers that predate it: do not offer that then.',
            }),
        harvestParcelId: z.string().nullable().optional().openapi({
            description:
                'The field this harvest is known to come from, by the operation or the planting it records. '
                + 'Used when `harvest.parcelId` is absent, so offer it as the selected field. Null when neither names '
                + 'one field, when the entry is no harvest, and while its lot is in stock.',
        }),
        mayEdit: z.boolean().openapi({
            description:
                'Whether THIS caller may correct the entry. An ordinary note is open to every writer; the ' +
                'row of a treatment or activity, to the person who recorded it and to a farm ' +
                'administrator. Advisory: the write re-checks and answers 403 `TREATMENT_EDIT_NOT_PERMITTED`.',
        }),
        mayDelete: z.boolean().openapi({
            description:
                'The same question for removal, answered separately because the two rules may ' +
                'diverge. The delete re-checks and answers 403 `TREATMENT_DELETE_NOT_PERMITTED`.',
        }),
        stock: recordStockShape,
    })
    .passthrough()
    .openapi('LogEntryDetail');

/**
 * The folded treatment a ДНЕВНИК row stands for (#1740, documented by #1832).
 *
 * ## Why this was missing, and what it cost
 *
 * `LogEntry` published six properties and the fold shipped without following.
 * Two clients read this object anyway — the web's «Изтегли дневник (PDF)»
 * button and agrent-ios #321's entry screen both take `treatmentGroupId` from
 * the row — so they agreed with the server by having read its source, not its
 * spec. A reader of `LogEntry` would have concluded the fold was not shipped.
 *
 * Declared flat rather than as `LogEntry` plus this field: see the note on
 * `logEntryShape` for why a `$ref` inside `allOf` is the wrong shape here.
 *
 * ## Which response carries it
 *
 * ONLY the paged `{ rows, nextCursor }` shape. `JournalRepository.listPaginated`
 * is the single method that attaches it; the bare-array default
 * (`listLogEntries`). The `?deleted=` trash view went with «Кошче» (2026-10-24)
 * do not. That is why this extends the row type for one branch of the union
 * rather than being added to `LogEntry` itself — on the other two shapes the
 * field genuinely is not there, and declaring it would be the same kind of lie
 * in the other direction.
 *
 * ## Always present, including on a manual entry
 *
 * `parcelCount: 0` is how a free-hand entry reads, NOT an absent object. A
 * client testing the object's truthiness therefore treats every row as a
 * treatment; `parcelCount > 0` is the discriminator, and it is what the web
 * gates the PDF button on, because the per-treatment PDF route answers 404
 * `TREATMENT_NOT_FOUND` for a treatment with no lines.
 *
 * `completedCount` and `complete` are deliberately NOT here: they belong to
 * `GET /journal/treatments/{treatmentGroupId}`, and documenting them on the
 * row would invite a client to look for fields it will never receive.
 */
const Treatment = z
    .object({
        treatmentGroupId: z.string(),
        occurredOn: z
            .string()
            .openapi({
                description:
                    'The day the work happened as the FARM sees it (`YYYY-MM-DD`, Europe/Sofia), ' +
                    'not a UTC slice of `occurredAt`. For a free-hand entry typed between 00:00 ' +
                    'and 03:00 in Sofia those two differ by a day.',
                example: '2026-03-09',
            }),
        mayDelete: z.boolean().openapi({
            description:
                'Whether THIS caller may withdraw this treatment — computed server-side so a ' +
                'client can offer «Изтрий» only where pressing it would succeed. It is not a ' +
                '`createdByUserId` field, deliberately: the rule is creator-or-admin AND single ' +
                'authorship, and the second arm refuses admins too, so no field on one row can ' +
                'express it. False on an ordinary manual entry, which has no treatment to ' +
                'withdraw. Advisory, not the control: the route re-checks and answers 403 ' +
                '`TREATMENT_DELETE_NOT_PERMITTED` or 409 `TREATMENT_MIXED_AUTHORSHIP`.',
        }),
        mayCorrect: z.boolean().openapi({
            description:
                'Whether THIS caller may CORRECT this treatment (#2172) — the flag to gate ' +
                '«Коригирай» on.\n\n' +
                '**Do not reuse `mayDelete` for this.** The two rules agree today, and they are ' +
                'separate fields because #2280 asks the owner whether to narrow deletion now that ' +
                'a withdrawal is irreversible. If it narrows, a client gating the correction on ' +
                '`mayDelete` would silently hide «Коригирай» from the creators who may still ' +
                'correct — a control missing from the person entitled to it, with nothing failing.\n\n' +
                'Same two arms as its sibling: creator-or-admin AND single authorship, the second ' +
                'refusing admins too. False on an ordinary manual entry, which has no treatment ' +
                'to correct. Advisory, not the control: the matching `PUT …/definition` re-checks ' +
                'and answers 403 `TREATMENT_EDIT_NOT_PERMITTED` or a 409.\n\n' +
                '**True for a BARE ACTIVITY too, and this flag does not tell you which route to ' +
                'use.** резитба, обработка на почвата and прибиране are correctable as of #2373, ' +
                'and this flag was always true for them because it is computed from authorship ' +
                'with no condition on the kind — so before that route existed a farmer was told ' +
                'they could correct a pruning while the only correction route refused the handle.\n\n' +
                'Pick the route on `kind`: an activity goes to `PUT ' +
                '/journal/activities/{treatmentGroupId}/definition`, a treatment to `PUT ' +
                '/journal/treatments/{treatmentGroupId}/definition`. A bare handle sent to the ' +
                'treatment route is refused `NOT_A_TREATMENT`, and the reverse `NOT_AN_ACTIVITY`. ' +
                'So gate the CONTROL on `mayCorrect` and choose the ADDRESS by `kind`.\n\n' +
                '**Read it as `mayCorrect === false`, never `!mayCorrect`.** An ABSENT field is a ' +
                'row cached before the field existed, and this list reads through a persistent ' +
                'cache; treating absence as denial hides the control from the person who recorded ' +
                'the treatment. A stale permit costs one refusal, a stale denial costs a farmer ' +
                'their own record.',
        }),
        kind: z.string().nullable().openapi({
            description:
                'The row\u2019s `FieldOperationType`: `SPRAY`, `FERTILIZE`, `SEED`, `PRUNE`, '
                + '`CULTIVATE`, `HARVEST` or `OTHER`. Widened by #2316 \u2014 it read \u201c`SPRAY` or '
                + '`FERTILIZE`\u201d while the field could already carry the others.\n\n'
                + '**Switch on this, not on `parcelCount`.** A bare activity \u2014 pruning, '
                + 'cultivation, harvest \u2014 has parcel lines just as a treatment does, so a client '
                + 'reading `parcelCount > 0` as \u201cthis is a treatment\u201d offers correction and the '
                + 'per-treatment PDF on a row with no product or dose to correct, and the correction '
                + 'then refuses with `NOT_A_TREATMENT`.\n\n'
                + '**The two controls no longer gate on the same kinds.** They did while `SPRAY` '
                + 'and `FERTILIZE` were the only treatments; #2316 added сеитба, which is '
                + 'correctable but not in the register:\n\n'
                + '| control | kinds |\n'
                + '| --- | --- |\n'
                + '| «Коригирай» — correct the treatment | `SPRAY`, `FERTILIZE`, `SEED` |\n'
                + '| «Изтегли PDF» — per-treatment БАБХ extract | `SPRAY`, `FERTILIZE` |\n\n'
                + 'Reusing one rule for the other fails in both directions: a farmer is denied a '
                + 'correction they may make on their own sowing, or is offered a register extract '
                + 'the server answers `NOT_IN_BABH_REGISTER` to. Read `mayCorrect` as well for the '
                + 'first — the kind says the record HAS something to correct, `mayCorrect` says '
                + 'this caller may.\n\n'
                + '`null` is a row whose task predates the column, which the register reads by '
                + 'deriving from the title \u2014 treat it as a treatment, because that is all the '
                + 'field operations of that era were.',
        }),
        productName: z.string().nullable(),
        harvestKg: z
            .number()
            .nullable()
            .openapi({
                description:
                    'The harvest\u2019s «Продукция» in kilograms \u2014 ONE total for the activity, never '
                    + 'apportioned across parcels (agrent-ios #446).\n\n'
                    + '`null` on everything that is not a HARVEST, and on a harvest whose total was '
                    + 'never recorded or has been cleared. **`null` and `0` are different '
                    + 'statements**: 0 kg is a measured harvest of nothing.\n\n'
                    + 'Added because the figure was readable NOWHERE. It lives on a `LogQuantity`, '
                    + 'and the only read that returned it \u2014 '
                    + '`GET …/activities/{treatmentGroupId}/definition` \u2014 is write-gated by '
                    + 'design, since its body exists to be edited. So the farmer who recorded a '
                    + 'yield could not see it again on the row they recorded it from.\n\n'
                    + '**Derived from the TASK\u2019s `operationType`, not from the quantity\u2019s '
                    + 'measure.** `WEIGHT` does not mean produce: a correction to a treatment writes '
                    + 'a quantity with the product\u2019s own measure, which is `WEIGHT` for anything '
                    + 'sold by the kilogram. Filtering on the measure would report a '
                    + 'fertiliser\u2019s APPLIED kilograms as a yield \u2014 the same misreading that once '
                    + 'printed «Общо за мероприятието» in a column headed «Вид» (#2364).',
            }),
        parcelCount: z.number().int().openapi({
            description:
                '0 on an ordinary manual entry. The discriminator for \u201cis this a treatment\u201d.\n\n'
                + '**It counts COMPLETED lines, not all of them.** The figure comes from a query '
                + 'keyed on the journal entries, and a PENDING line has none \u2014 the entry is written '
                + 'on completion. So on a partially-written treatment this is smaller than '
                + '`lineCount`, and the difference is `pendingCount`.',
        }),
        pendingCount: z.number().int().openapi({
            description:
                'Lines of this treatment still PENDING (#2299). `0` on a finished treatment and '
                + 'on an ordinary manual entry, which has no lines at all.\n\n'
                + '**Badge on `pendingCount > 0`**, not on `parcelCount !== lineCount` \u2014 a '
                + 'free-hand entry has 0 for both and must not read as unfinished.\n\n'
                + 'A partially-written treatment is resumable: re-send `POST '
                + '\u2026/journal/treatments` with the SAME `Idempotency-Key` and the replay path '
                + 'finishes the remaining lines rather than duplicating the finished ones. '
                + '`GET \u2026/treatments/{id}/definition` returns everything that request needs. '
                + 'Withdrawing and re-recording also works and is what the farmer had before, but '
                + 'it destroys the lines that did land.',
        }),
        lineCount: z.number().int().openapi({
            description:
                'Every line of this treatment, finished or not. `parcelCount + pendingCount` on a '
                + 'consistent row; carried separately rather than derived so a client never has to '
                + 'infer one of the three from the other two.',
        }),
        totalAreaHa: z.number().openapi({
            description: 'HECTARES, as stored. The web renders decares; the conversion belongs where the number is shown.',
        }),
        blockNames: z.array(z.string()),
        doseValue: z.number().nullable(),
        doseUnit: z.string().nullable().openapi({ description: 'The unit SYMBOL, not its id.' }),
        targetNote: z.string().nullable(),
        applicationTechnique: z.string().nullable(),
        startTime: z.string().nullable().openapi({ example: '07:30', description: 'When the work began, on the farm’s clock; null when it was not recorded (#4146).' }),
        phenophase: z.string().nullable().openapi({
            description:
                'Фенофаза/BBCH as captured on the line (#2072). No product fallback — a growth stage is an observation of the crop on a day, so null means not captured and nothing else can supply it. Not printed in the ХИМИЧНИ ОБРАБОТКИ table, which has no such column.',
        }),
        quarantinePeriodDays: z.number().int().nullable().openapi({
            description: "The line's own period, falling back to the product's.",
        }),
        earliestHarvestOn: z.string().nullable().openapi({
            description:
                'Computed server-side from the period that applied ON THE DAY, so every client ' +
                'shows the same date and it matches the PDF. Null when no period was captured — ' +
                'never the treatment day itself, which would read as "harvest today".',
            example: '2026-03-30',
        }),
        recordedInDiary: z.boolean(),
    })
    .openapi('Treatment');

/**
 * A row of the PAGED journal list: an entry plus its folded treatment.
 *
 * Separate from `LogEntry` because only this branch of the union carries
 * `treatment` — see the note on `Treatment`.
 */
const JournalFoldedRow = z
    .object({ ...logEntryShape, treatment: Treatment })
    .passthrough()
    .openapi('JournalFoldedRow');

const StaleDataError = ApiErrorResponseSchema.openapi('StaleDataError', {
    description:
        'A 409 `STALE_DATA` from the optimistic lock. `error.details.currentVersion` carries ' +
        'the version the server holds — read it from `error.details`, NOT from the body root. ' +
        'A client that treats this as success loses the operator’s edit (#921/#922).' +
        '\n\nThe code is named here because this response had the only 409 in the spec that ' +
        'did not name one (#1391). It explained the semantics and the field to read, and never ' +
        'wrote the literal a client switches on — so the only `code` value visible was this ' +
        'schema\'s inherited `example: "NOT_FOUND"`, which is a plausible thing to code against ' +
        'and wrong. Four sibling 409s already name theirs in prose exactly like this: see ' +
        '`FarmProfileStaleDataError`, `OperationParcelStaleDataError` and `ItemNameConflictError`.',
});

/**
 * The journal list's query contract, mirroring `JournalQuerySchema` in
 * `src/app/api/t/[tenantSlug]/journal/route.ts`.
 *
 * It was undocumented: the operation published only `tenantSlug`, so a client
 * reading the spec saw a list endpoint with no way to filter it, while eleven
 * parameters were live. That is the direction that costs a client release —
 * agrent-ios had to read the route source to find `locationId`.
 *
 * Kept as prose descriptions rather than a shared schema import because the
 * route's object is `.strip()`ed and carries coercions (`z.coerce.number`,
 * `csvEnumField`) whose INPUT shape is a string — documenting the parsed type
 * would describe what the handler receives, not what a client sends.
 */
const JournalListQuery = z.object({
    limit: z.coerce.number().int().min(1).max(100).optional().openapi({
        param: { name: 'limit', in: 'query' },
        description:
            'Page size, 1-100. Sending EITHER `limit` or `cursor` switches the response from a ' +
            'flat array to `{ rows, nextCursor }` — see the operation description.',
    }),
    cursor: z.string().optional().openapi({
        param: { name: 'cursor', in: 'query' },
        description:
            'Opaque keyset cursor from a previous `nextCursor`. A position, not a timestamp to ' +
            'parse or construct: a client that builds its own has coupled itself to the sort key.',
    }),
    type: z.string().optional().openapi({
        param: { name: 'type', in: 'query' },
        description:
            'Comma-separated `LogEntryType` members, e.g. `INPUT_APPLICATION,HARVEST`. An ' +
            'invalid member is a 400 rather than a silent drop. Omit the parameter to clear the ' +
            'facet — an empty value matches nothing.',
    }),
    status: z.string().optional().openapi({
        param: { name: 'status', in: 'query' },
        description: 'Comma-separated `LogEntryStatus` members. Same rules as `type`.',
    }),
    q: z.string().optional().openapi({
        param: { name: 'q', in: 'query' },
        description: 'Case-insensitive substring search over `title` and `notes`.',
    }),
    occurredFrom: z.string().optional().openapi({
        param: { name: 'occurredFrom', in: 'query' },
        description: 'Inclusive lower bound on `occurredAt`. Either bound may be sent alone.',
    }),
    occurredTo: z.string().optional().openapi({
        param: { name: 'occurredTo', in: 'query' },
        description: 'Inclusive upper bound on `occurredAt`.',
    }),
    occurredOn: z.string().optional().openapi({
        param: { name: 'occurredOn', in: 'query' },
        description:
            'A period as whole days on the farm\'s clock, `2026-11-01|2026-11-30`; either side may be '
            + 'empty. Takes the place of `occurredFrom` and `occurredTo`.',
        example: '2026-11-01|2026-11-30',
    }),
    deleted: z.enum(['true', 'false']).optional().openapi({
        param: { name: 'deleted', in: 'query' },
        description:
            'The recycle bin — soft-deleted entries ONLY, never mixed with live ones. Escalates ' +
            'to an admin check and returns `{ entries }`, a third response shape.',
    }),
    entry: z.string().max(64).optional().openapi({
        param: { name: 'entry', in: 'query' },
        description:
            'One record, by the id of any of its entries: a page with the row it folds into, ' +
            '`treatment` included, or an empty page. `GET …/journal/{id}` answers without `treatment`.',
    }),
    crop: z.string().optional().openapi({
        param: { name: 'crop', in: 'query' },
        description:
            'Comma-separated `Parcel.cropType` values. Matches through the entry\'s operation ' +
            'LINE, so a free-hand entry with no line never matches — the intended ' +
            'agronomic-only scope, not an omission.',
    }),
    locationId: z.string().optional().openapi({
        param: { name: 'locationId', in: 'query' },
        description:
            'A «блок» — the `Location` a shapefile import creates. Matches an entry reached by ' +
            'EITHER path: one a person linked to the block explicitly, or one whose operation ' +
            'line sits on a parcel belonging to it. The second path is where the bulk of a ' +
            'ДНЕВНИК lives, because the spray flow writes an operation line and no location ' +
            'link; the second path was added for #1544, before which automatic spray records were ' +
            'absent from a block-filtered journal with nothing to say so.',
    }),
    cropPlanId: z.string().optional().openapi({
        param: { name: 'cropPlanId', in: 'query' },
        description: 'Entries linked to a planting of this crop plan, for the plan-detail tab.',
    }),
});

/**
 * What a recorded treatment answers with.
 *
 * `treatmentGroupId` is the HANDLE, and it is returned on both a fresh write
 * and a replay — it is how a client addresses the treatment afterwards (the
 * Дневник row, the per-entry PDF), so a client that lost the 200 is not
 * stranded. `replayed` says which of the two happened, because a saved screen
 * claiming "3 parcels recorded" must be true either way.
 */
const TreatmentParams = TenantParams.extend({
    treatmentGroupId: z
        .string()
        .openapi({ param: { name: 'treatmentGroupId', in: 'path' } }),
});

/**
 * A treatment looked up by its handle.
 *
 * `complete` is a THIRD answer rather than a detail, and a client needs all
 * three to act correctly after a save whose response was lost. See the
 * operation description.
 */
/** The ДНЕВНИК as a PDF document. Mirrors `locations.paths.ts`'s own. */
const TreatmentPdfBody = z.string().openapi({
    format: 'binary',
    description: 'The \u0414\u041d\u0415\u0412\u041d\u0418\u041a pages for this treatment, as a PDF document.',
});

const ActivityDiaryPdfBody = z.string().openapi({
    format: 'binary',
    description:
        'This activity\u2019s page of \u00ab\u0414\u041d\u0415\u0412\u041d\u0418\u041a \u041d\u0410 \u0421\u0422\u041e\u041f\u0410\u041d\u0421\u0422\u0412\u041e\u0422\u041e\u00bb, as a PDF document. NOT '
        + '\u041f\u0440\u0438\u043b\u043e\u0436\u0435\u043d\u0438\u0435 1 \u2014 see the operation description.',
});

const TreatmentDefinitionLine = z
    .object({
        parcelId: z.string(),
        parcelName: z.string(),
        locationId: z.string().openapi({
            description:
                'The block the parcel sits in \u2014 the treatment\u2019s fan-out key, and what a client '
                + 'filters a parcel picker by when offering parcels to ADD.\n\n'
                + '**Not nullable, and it never was in the data.** `Parcel.locationId` is NOT NULL '
                + 'with a required relation to its block, and the record path keys its per-block '
                + 'grouping on it with no null check \u2014 which only works because of that: a parcel '
                + 'without a block could not be grouped, so it could not be recorded as a treatment '
                + 'at all. It was declared nullable defensively, and that cost a client a branch it '
                + 'was about to write for a shape the schema forbids.',
        }),
        treatedAreaHa: z.number().nullable().openapi({
            description:
                '**NULL means the WHOLE parcel**, and it is not an empty value. The register prints '
                + '`treatedAreaHa ?? parcel.areaHa`, so substituting the parcel area here would turn an '
                + 'absence into a claim \u2014 and a correction that round-tripped this prefill would then '
                + 'persist a number nobody typed. Send it back as null to leave it meaning the whole parcel.',
        }),
    })
    .openapi('TreatmentDefinitionLine');

const TreatmentDefinition = z
    .object({
        treatmentGroupId: z.string(),
        version: z.number().int().openapi({
            description:
                'The GROUP\u2019s version, to be sent back as `If-Match` on a correction. From the '
                + 'treatment\u2019s own row (#2172), not from the lines: `OperationParcel.version` is per '
                + 'row and a correction may ADD or DROP a parcel, so there is no stable set of row '
                + 'versions to compare against. `0` for a treatment recorded before the group row '
                + 'existed \u2014 the backfill starts at 0 rather than claiming a version it never served.',
        }),
        kind: z.enum(TREATMENT_KINDS).openapi({
            description:
                'Which treatment this definition describes. Built from `TREATMENT_KINDS`, the same '
                + 'constant the server maps a stored `operationType` through, so the published '
                + 'members and the ones a response can actually carry cannot drift apart.\n\n'
                + '`SEED` was missing here until #2316 — and so was the producer, which collapsed a '
                + 'sowing to `SPRAY`, making the two agree with each other and with nothing else. A '
                + 'client that gated «Изтегли PDF» on this field was offered the per-treatment PDF '
                + 'for a сеитба and answered `NOT_IN_BABH_REGISTER`.\n\n'
                + '`SPRAY` for a task predating the `operationType` column, which is how the '
                + 'register already reads those rows.',
        }),
        occurredOn: z.string().nullable().openapi({
            description: 'The farm day, from the first completed line. Null when no line is marked yet.',
        }),
        title: z.string().nullable(),
        applicationTechnique: z.string().nullable(),
        targetNote: z.string().nullable(),
        productItemId: z.string(),
        productName: z.string(),
        pppRegistrationNo: z.string().nullable().openapi({
            description: 'From the PRODUCT, not the line \u2014 it is a property of the registration.',
        }),
        doseValue: z.number(),
        doseUnitId: z.string(),
        doseUnitSymbol: z.string().nullable().openapi({
            description:
                'The dose unit\u2019s SYMBOL, beside its id, because the id cannot be rendered.\n\n'
                + 'It exists for the correction TRAIL. That stores a whole `previous` definition so '
                + 'an inspector can read what a value used to be, and \u00abБеше: 2\u00bb is not a dose \u2014 a '
                + 'client holding only a cuid can say the dose CHANGED but not what it was.\n\n'
                + 'Carried rather than resolved client-side on purpose: a trail entry is a '
                + 'historical record, and resolving ids against TODAY\u2019s unit catalogue would '
                + 'render a symbol the row never meant if a unit were ever renamed.',
            example: 'L/ha',
        }),
        waterRateValue: z.number().nullable(),
        waterRateUnitId: z.string().nullable(),
        waterRateUnitSymbol: z.string().nullable().openapi({
            description: 'The water-rate unit\u2019s symbol, on the same terms as `doseUnitSymbol`.',
            example: 'L/ha',
        }),
        quarantinePeriodDays: z.number().int().nullable().openapi({
            description:
                'POINT-IN-TIME. Nothing records what the period WAS when an old line was completed, so '
                + 'this is what was captured then \u2014 including nothing. Do not substitute today\u2019s '
                + 'product value: it would make the document authoritative about a number nobody captured.',
        }),
        startTime: z.string().nullable().openapi({ example: '07:30', description: 'When the work began, on the farm’s clock; null when it was not recorded (#4146).' }),
        phenophase: z.string().nullable().openapi({
            description:
                'POINT-IN-TIME, same reasoning. A plausible guess would make a regulated document '
                + 'authoritative about something nobody observed.',
        }),
        lines: z.array(TreatmentDefinitionLine),
    })
    .openapi('TreatmentDefinition', {
        description:
            'A recorded treatment\u2019s COMPLETE definition, field-for-field re-submittable as the '
            + 'create body. That is the requirement rather than a convenience: a correction replaces the '
            + 'definition, so anything this cannot express is a field a correction would silently drop.',
    });

const TreatmentCorrectionEntry = z
    .object({
        correctedAt: z.string().datetime().openapi({ example: '2026-10-24T18:40:00.000Z' }),
        correctedBy: z.string().nullable().openapi({
            description:
                'A DISPLAY NAME, not a user id \u2014 this is what «\u041a\u043e\u0440\u0438\u0433\u0438\u0440\u0430\u043d\u043e \u043e\u0442 \u2026» prints. Resolved per read rather than '
                + 'stored on the row: a stored name would freeze at correction time, so a later '
                + 'rename would leave the register attributing a correction to a name its owner no '
                + 'longer uses.\n\n'
                + '`null` when the correction was filed by a job with no actor, or when the account '
                + 'has since been removed. That is deliberate \u2014 the record says a correction '
                + 'happened and declines to name someone it cannot name, rather than printing an '
                + 'opaque id at a farmer.',
        }),
        changedFields: z.array(z.string()).openapi({
            description:
                'Which fields THIS correction changed, by name. A correction that changed nothing '
                + 'files no row at all, so this is never empty.',
            example: ['targetNote', 'occurredOn'],
        }),
        previous: TreatmentDefinition.nullable().openapi({
            description:
                'The WHOLE definition as it stood before this correction, not a diff (owner '
                + 'decision 2026-10-24). A diff needs the reader to already hold the state it was '
                + 'a diff against, and the point of the record is that the state is gone.',
        }),
    })
    .openapi('TreatmentCorrectionEntry');

const TreatmentCorrectionTrail = z
    .object({
        treatmentGroupId: z.string(),
        version: z.number().int().openapi({
            description:
                'The treatment\u2019s CURRENT version, so a client holding an older one can tell its '
                + 'trail is stale without a second read.',
        }),
        corrections: z.array(TreatmentCorrectionEntry).openapi({
            description:
                'Newest first, capped at 50. Empty for a treatment nobody has corrected \u2014 which '
                + 'is what a client should check before showing «\u041a\u043e\u0440\u0438\u0433\u0438\u0440\u0430\u043d\u043e \u043d\u0430 \u2026».',
        }),
    })
    .openapi('TreatmentCorrectionTrail');


const TreatmentSummary = z
    .object({
        treatmentGroupId: z.string(),
        parcelCount: z.number().int().openapi({
            description: 'Lines across every block \u2014 planned, not necessarily recorded.',
        }),
        completedCount: z.number().int().openapi({
            description:
                'Of those, how many are DONE. A line gets its \u0414\u041d\u0415\u0412\u041d\u0418\u041a entry when it is marked DONE, so this is how much of the treatment the register actually has.',
        }),
        taskIds: z.array(z.string()),
        occurredOn: z.string().nullable().openapi({
            description:
                'The calendar DAY the treatment happened, `YYYY-MM-DD`. Null when nothing has been marked yet \u2014 an unmarked line has no date.',
        }),
        complete: z.boolean().openapi({
            description:
                'True only when `completedCount === parcelCount` and at least one line exists. False means partly recorded: retry on the SAME handle and the write finishes the rest.',
        }),
        stock: recordStockShape,
    })
    .openapi('TreatmentSummary');

const RecordedTreatment = z
    .object({
        treatmentGroupId: z.string().openapi({
            description:
                'The treatment handle. Equals the `Idempotency-Key` you sent; a UUID minted by the server when you sent none.',
        }),
        parcelCount: z.number().int().openapi({
            description: 'Lines written across every block — the number to show the farmer.',
        }),
        taskIds: z.array(z.string()).openapi({
            description:
                'One per BLOCK, not per parcel. The register joins a block through the task\u2019s location link, so a treatment spanning three blocks is three tasks.',
        }),
        replayed: z.boolean().openapi({
            description: 'True when this request resolved onto an existing treatment and wrote nothing.',
        }),
    })
    .openapi('RecordedTreatment');

const WaitingSpraySchema = z
    .object({
        product: z.string(),
        sprayedOn: z.string().openapi({ description: '`YYYY-MM-DD` on the farm.' }),
        periodDays: z.number().int().nullable().openapi({ description: 'The waiting period captured with the treatment. Null: not recorded.' }),
        harvestFrom: z.string().nullable().openapi({ description: 'The first allowed day. Null when the period is not recorded.' }),
        parcels: z.array(z.object({ id: z.string(), name: z.string() })),
    })
    .openapi('WaitingSpray');

const WaitingPeriodsSchema = z
    .object({
        day: z.string(),
        harvestFrom: z.string().nullable().openapi({ description: 'The first day every parcel asked about may be harvested, as far as is recorded. Null when nothing is waiting, and while `unknown` is not empty: the days in `waiting` then say only «not before».' }),
        waiting: z.array(WaitingSpraySchema).openapi({ description: 'Still inside their period on that day, the one that lasts longest first.' }),
        unknown: z.array(WaitingSpraySchema).openapi({ description: 'Sprayed in the last 120 days with no period recorded. Say so; it is not permission.' }),
    })
    .openapi('WaitingPeriods');

const RegisterFindingSchema = z
    .discriminatedUnion('code', [
        z.object({ code: z.literal('NUMBER_NOT_FOUND'), number: z.string() }),
        z.object({ code: z.literal('NOT_ACTIVE') }),
        z.object({ code: z.literal('OTHER_CROPS'), crop: z.string(), crops: z.array(z.string()) }),
        z.object({ code: z.enum(['DOSE_ABOVE', 'DOSE_BELOW']), limit: z.number(), unit: z.string() }),
        z.object({ code: z.literal('PERIOD_SHORTER'), days: z.number().int() }),
    ])
    .openapi('RegisterFinding', { description: 'What does not agree. `limit` is in the unit that was sent. Crops are in Bulgarian, as the register names them.' });

const RegisterCheckSchema = z
    .object({
        registerOf: z.string().nullable().openapi({ description: 'The day the register in use was taken over, `YYYY-MM-DD`: say it beside a finding. Null: nothing was checked.' }),
        findings: z.array(RegisterFindingSchema),
        unclear: z.array(z.enum(['PRODUCT', 'CROP', 'DOSE', 'PERIOD'])).openapi({ description: 'What the register does not say clearly. Say nothing of it on a form; it is not agreement.' }),
    })
    .openapi('RegisterCheck');

const RegisterProductsSchema = z
    .object({
        registerOf: z.string().nullable().openapi({ description: 'The day the register in use was taken over. Null: none was, and the list is empty.' }),
        products: z.array(z.object({ name: z.string(), number: z.string().openapi({ description: 'The authorisation number, without its day.' }) })),
    })
    .openapi('RegisterProducts');

const ReasonSchema = z
    .discriminatedUnion('kind', [
        z.object({
            kind: z.literal('SPRAY'),
            entryId: z.string().nullable().openapi({ description: 'The diary record, for `GET /journal/{id}`. Null when it has none.' }),
            product: z.string(), day: z.string(), periodDays: z.number().int().nullable(), parcels: z.array(z.string()),
        }),
        z.object({ kind: z.literal('TASK'), taskId: z.string(), title: z.string(), day: z.string() }),
    ])
    .openapi('ConclusionReason', { description: 'A record the conclusion rests on. Show each as a link to it.' });

const FieldConclusionSchema = z
    .discriminatedUnion('code', [
        z.object({ code: z.literal('HARVEST_WAITS'), from: z.string(), periodUnknown: z.boolean(), because: z.array(ReasonSchema) }),
        z.object({ code: z.literal('PLAN_TOO_EARLY'), planned: z.string(), from: z.string(), periodUnknown: z.boolean(), because: z.array(ReasonSchema) }),
        z.object({ code: z.literal('PERIOD_NOT_RECORDED'), because: z.array(ReasonSchema) }),
        z.object({ code: z.literal('NOT_IN_REGISTER'), findings: z.array(RegisterFindingSchema), because: z.array(ReasonSchema) }),
    ])
    .openapi('FieldConclusion', {
        description:
            '`HARVEST_WAITS`: not to be harvested on `day`, and `from` when it may be. `PLAN_TOO_EARLY`: a planned harvest falls inside a waiting period. '
            + '`periodUnknown: true` on either: another spray there has no period recorded, so `from` is a «not before» and never permission. '
            + '`PERIOD_NOT_RECORDED`: sprayed, with no period recorded. `NOT_IN_REGISTER`: a recent spraying does not agree with the БАБХ register. Leave out a code you do not know.',
    });

const FieldConclusionsSchema = z
    .object({
        day: z.string(),
        conclusions: z.array(FieldConclusionSchema),
        cut: z.boolean().openapi({ description: 'Not everything was worked out, so there may be more: say so.' }),
        registerOf: z.string().nullable().openapi({ description: 'The day of the register used. Null: none is loaded, so nothing was compared with it.' }),
    })
    .openapi('FieldConclusions');

export function registerJournalPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/conclusions',
        operationId: 'getFieldConclusions',
        summary: 'What follows for some fields on a day, with the reasons',
        description:
            'Rules over the recorded sprayings, the planned harvests and the БАБХ register, for parcels, whole blocks or both. Each conclusion names '
            + 'the records it rests on. An empty list means that nothing recorded stands in the way, and only what is recorded was checked: never say that a field is safe.',
        tags: ['Journal'],
        params: TenantParams,
        query: WaitingPeriodQuerySchema,
        success: { status: 200, description: 'The conclusions, with their reasons.', schema: FieldConclusionsSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/register-products',
        operationId: 'listRegisterProducts',
        summary: 'The product names of the БАБХ register',
        description:
            'All active products, about 800 names, to be matched on the client while one is typed: keep it and ask again with '
            + '`If-None-Match`. Names and authorisation numbers only. It gives no dose and no waiting period, so do not present it as advice.',
        tags: ['Journal'],
        params: TenantParams,
        success: { status: 200, description: 'The names, with the day of the register.', schema: RegisterProductsSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/register-check',
        operationId: 'checkSprayInRegister',
        summary: 'What of a spraying does not agree with the БАБХ register',
        description:
            'A product of the farm (`itemId`) or one being typed (`product`, `number`), with the crop, the dose and the waiting period, '
            + 'beside the register of authorised products. A WARNING for the last step before saving; no route refuses a treatment for it. '
            + 'It never suggests a product or a dose. No findings is not a statement that all is in order: read `unclear` and `registerOf`.',
        tags: ['Journal'],
        params: TenantParams,
        query: RegisterCheckQuerySchema,
        success: { status: 200, description: 'The findings, with the day of the register.', schema: RegisterCheckSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/waiting-period',
        operationId: 'getWaitingPeriods',
        summary: 'Which sprays stand in the way of a harvest',
        description:
            'For parcels, whole blocks or both, and a day: the recorded treatments whose waiting period (карантинен срок) has not '
            + 'ended by then. A WARNING to show before a harvest is recorded or planned; no route refuses one. Two empty lists '
            + 'mean that nothing recorded stands in the way, and only what is in the diary was checked.',
        tags: ['Journal'],
        params: TenantParams,
        query: WaitingPeriodQuerySchema,
        success: { status: 200, description: 'The sprays, with their first allowed day.', schema: WaitingPeriodsSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal',
        operationId: 'listJournalEntries',
        summary: 'List journal entries',
        description:
            'Returns a FLAT array by default. With `limit` or `cursor` it returns ' +
            '`{ rows, nextCursor }` and carries a weak ETag (honours `If-None-Match` with 304). ' +
            'With `deleted=true` it returns `{ entries }` and escalates to an admin check. ' +
            'Three bodies on one operation — a client must branch on the query it sent.\n\n' +
            '**The PAGINATED branch is the \u0414\u041d\u0415\u0412\u041d\u0418\u041a and folds one row per ' +
            'treatment (#1740).** A treatment writes one `INPUT_APPLICATION` entry per line \u2014 twelve ' +
            'parcels in three blocks is twelve entries \u2014 and the register shows ONE row. Each row ' +
            'stays ENTRY-SHAPED, carrying `id`, `type` and `status` at the top level with the ' +
            'treatment detail in an added `treatment` object, so a client that decodes rows as ' +
            'entries keeps working and ignores the extra key. The `id` is a real entry id that ' +
            '`GET /journal/{id}` answers.\n\n' +
            '`treatment` carries `treatmentGroupId` (the handle), `occurredOn` as a DAY, `kind`, ' +
            '`productName`, `parcelCount`, `totalAreaHa`, `blockNames`, `doseValue` + `doseUnit`, ' +
            '`targetNote`, `applicationTechnique`, `quarantinePeriodDays` and a server-computed ' +
            '`earliestHarvestOn`. An entry belonging to no treatment folds to ITSELF and its ' +
            '`treatment.parcelCount` is 0 \u2014 one list, both kinds.\n\n' +
            '`earliestHarvestOn` is computed from the period captured ON THE DAY (#1775), falling ' +
            'back to the product for lines written before that was stored. Same resolution the ' +
            '\u0414\u041d\u0415\u0412\u041d\u0418\u041a PDF uses, so the list and the document cannot ' +
            'disagree about the same number. Null when no period was captured \u2014 never the ' +
            'treatment day, which would read as \u201charvest today\u201d.\n\n' +
            '**Ordered by `occurredAt` \u2014 the day the work HAPPENED \u2014 newest first, not by the ' +
            'day the row was typed** (owner ruling 2026-10-14; see #1771). So a back-dated ' +
            'treatment sorts to its own date rather than to the top. The `cursor` for this branch ' +
            'is opaque and encodes `(occurredAt, treatmentGroupId)`: a cursor naming a ROW cannot ' +
            'skip a folded treatment, and one that tried returned 3 treatments as 6 rows. Treat ' +
            'it as opaque and send back exactly what `nextCursor` gave you; a malformed cursor ' +
            'returns the FIRST page rather than a 400, so a stale bookmark is recoverable.',
        tags: ['Journal'],
        params: TenantParams,
        query: JournalListQuery,
        success: {
            status: 200,
            description:
                'Entries, in one of THREE shapes — the query decides which, and a client that ' +
                'assumes one reads an absent key from another as an empty list rather than as ' +
                'an error.\n\n' +
                '**Ordering, both branches: `occurredAt` descending — the day the work ' +
                'HAPPENED — with a tiebreak, so the order is TOTAL** (#1771). The paged branch ' +
                'pairs it with `treatmentGroupId` because it folds treatments; the flat branches ' +
                'pair it with `id` because they return rows. `occurredAt` on a diary entry is a ' +
                'DAY, so entries for the same day tie, and the flat read is capped at 200 — ' +
                'without a tiebreak an entry near that cap could appear in one read and not the ' +
                'next with nothing changed.\n\n' +
                '**Only the paged `{ rows, nextCursor }` shape carries `treatment`** — the ' +
                'folded ДНЕВНИК aggregate (#1832). The bare-array default and the `?deleted=` ' +
                'trash view return rows WITHOUT it, so a client that reads `treatment` must ' +
                'send `limit` to get the paged branch. On that branch the object is ALWAYS ' +
                'present, with `parcelCount: 0` on an ordinary manual entry rather than being ' +
                'absent, so `parcelCount > 0` is the discriminator for "this row stands for a ' +
                'treatment".',
            schema: z.union([
                // `?deleted=…` — the recycle-bin view. NO `treatment`:
                // the removed `?deleted=` trash view did not fold.
                z.object({ entries: z.array(LogEntryLike) }),
                // Paged — the ONLY shape carrying `treatment`, because
                // `JournalRepository.listPaginated` is the only method that
                // attaches it (#1832).
                z.object({ rows: z.array(JournalFoldedRow), nextCursor: z.string().nullable() }),
                // The default: a bare array, ETagged. NO `treatment` —
                // `listLogEntries` does not fold either.
                z.array(LogEntryLike),
            ]),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/journal',
        operationId: 'createJournalEntry',
        summary: 'Create a journal entry',
        description:
            'Send `Idempotency-Key` ALWAYS, minted BEFORE the first attempt and reused on every ' +
            'retry of the same logical write. The server maps it to `clientMutationId` under a ' +
            'unique index and returns the ORIGINAL entry on a replay. Minting a fresh key on ' +
            'retry means a response lost after the server committed creates a SECOND record (#924).\n\n' +
            'A linked id that is not this farm\'s is a 400 naming which one: `INVALID_LOCATION`, ' +
            '`INVALID_EQUIPMENT`, `INVALID_PLANTING`, `INVALID_OPERATION_PARCEL` (`operationParcelId`). ' +
            'A `harvest` payload on a PLANNED entry is a 400 `HARVEST_OUTPUT_NEEDS_DONE`, and one naming a ' +
            'field that is not this farm\'s is a 404 `PARCEL_NOT_FOUND`, one naming a product that is not this ' +
            'farm\'s, or that was deleted, is a 404 `PRODUCT_NOT_FOUND`, and a `harvest.sourceLotIds` ' +
            'that is not one of this farm\'s lots is a 400 `SOURCE_LOT_NOT_FOUND` (nothing is saved).',
        tags: ['Journal'],
        params: TenantParams,
        body: CreateLogEntrySchema,
        success: { status: 201, description: 'The created entry, or the original one on a replay.', schema: LogEntryLike },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/journal/treatments',
        operationId: 'recordDiaryTreatment',
        summary: 'Record a treatment already carried out',
        description:
            'The two-step \u00abНов запис\u00bb: pick a crop, tick parcels, describe one treatment. ' +
            'Recorded as DONE and dated by `occurredOn` \u2014 handing work to an operator stays in ' +
            '\u0417\u0430\u0434\u0430\u0447\u0438.\n\n' +
            'Send `Idempotency-Key` ALWAYS, minted BEFORE the first attempt and reused on every retry. ' +
            'Here it is also the TREATMENT HANDLE, returned as `treatmentGroupId`: the per-block writes ' +
            'derive their own keys from it, so a replay resolves on the handle rather than on any one of ' +
            'them, and the handle is what later addresses this treatment.\n\n' +
            '**A reused key RESUMES an unfinished treatment and REPLAYS a finished one.** A replay ' +
            '(`replayed: true`) happens only when every line is already DONE. If the treatment is ' +
            'partly recorded \u2014 any failure during marking leaves it so \u2014 this request finishes the ' +
            'remaining blocks and lines and answers `replayed: false`. It is safe to re-send: each ' +
            'block carries a derived idempotency key, so an existing block is replayed rather than ' +
            'duplicated, and only lines still pending are marked.\n\n' +
            '**A reused key is never REFUSED, and the body is not compared** (owner ruling ' +
            '2026-10-14). Reusing a key whose body differs returns the ORIGINAL treatment with ' +
            '`replayed: true` and writes nothing \u2014 the edit is silently not applied. So mint a NEW ' +
            'key the moment a field or the parcel set changes; the server cannot detect that you did ' +
            'not. This matches every other idempotent write in this API (journal entries, the cost ' +
            'batch, exchange messages), none of which compares a body, and it is stated here because ' +
            'the alternative \u2014 refusing the reuse \u2014 is what a client would reasonably assume.' +
            '\n\n' +
            '**The one key that IS refused: an ABANDONED handle, with 410 `TREATMENT_ABANDONED`.** ' +
            'An administrator can abandon a treatment that cannot be finished ' +
            '(`DELETE /journal/treatments/{treatmentGroupId}`, #1777). Its rows are soft-deleted but ' +
            'keep the handle, so this route can tell — and refuses, because a client still retrying a ' +
            'short 201 would otherwise sail past the replay, reach the create path and write the WHOLE ' +
            'treatment again under the same handle, undoing the abandon with nobody seeing it. Found by ' +
            'the agrent-ios session, whose outbox resends such a treatment on every launch. 410 rather ' +
            'than 404 so a client can tell "never landed, write afresh" from "do not send this again"; ' +
            'record the work under a NEW key if it still needs a register entry.' +
            '\n\n' +
            '`parcelIds` is ONE flat list that may span blocks \u2014 the server groups it and writes one ' +
            'field operation per block, because the register resolves a block through the task\u2019s ' +
            'location link.\n\n' +
            'No stock is deducted. A treatment is a RECORD of what was applied, and deducting from a lot ' +
            'the farmer may never have tracked would make the inventory wrong in the name of making the ' +
            'diary right (owner ruling 2026-10-13).\n\n' +
            'Refusals, each a 400 carrying `error.code`: `TREATMENT_DATE_INVALID` (a day that does not ' +
            'exist \u2014 2026-02-31 is refused, never rolled forward to 3 March), ' +
            '`TREATMENT_DATE_IN_FUTURE` (you cannot have sprayed tomorrow), `TREATMENT_NO_PARCELS` (an ' +
            'empty `parcelIds`), and `REFERENCE_NOT_IN_TENANT` with `params.reference` naming which list ' +
            'held the stranger \u2014 a 400 rather than a 404 so the refusal does not confirm the row ' +
            'exists on some other farm. `params.reference` is `parcels` and nothing else on this ' +
            'route.\n\n' +
            'A treatment day is the FARM\u2019s day (Europe/Sofia), not the server\u2019s UTC day, so ' +
            'recording today keeps working after local midnight.\n\n' +
            '`PRODUCT_IS_SAMPLE_ARCHETYPE` \u2014 the chosen `productItemId` or `fertilizerItemId` is a ' +
            'SAMPLE product, not a registered one, and the farm record needs a trade name. Refused ' +
            'BEFORE anything is written, so nothing is left behind: the underlying operation write ' +
            'refuses a sample only on the way to DONE, which would leave a partial treatment whose ' +
            'cause repeats on every retry \u2014 unfinishable and, with no delete-by-handle yet, ' +
            'unabandonable. Reachable only by id; a typed product NAME never resolves to a sample.\n\n' +
            'Inherited from the operation write underneath, all 400: `OPERATION_INPUT_AMBIGUOUS` (not ' +
            'exactly one input kind, or an id AND a name for the same kind), `PRODUCT_DOSE_REQUIRED` / ' +
            '`FERTILIZER_DOSE_REQUIRED`, `PRODUCT_NOT_FOUND` / `FERTILIZER_NOT_FOUND`, ' +
            '`PRODUCT_NAME_REQUIRED` (a name empty once trimmed), `FERTILIZER_EXPECTED` (the fertiliser ' +
            'field was given an item that is not a `FERTILIZER`; **the converse is deliberately NOT ' +
            'enforced** \u2014 a liquid fertiliser through a sprayer is a legitimate SPRAY, so the ' +
            'product field accepts any category), `PESTICIDE_REGULATORY_FIELDS_REQUIRED` (a typed name ' +
            'has to CREATE a plant protection product and the \u0417\u0417\u0420 registration number ' +
            'or quarantine period is missing \u2014 `params.missing` names which), and ' +
            '`DOSE_UNIT_HAS_NO_BASE` (a typed name has to create a product but the dose unit is not a ' +
            '`<base>-per-<area>` rate, so no stock unit can be derived \u2014 create the product from ' +
            'the catalogue instead).\n\n' +
            'Recording a treatment needs WRITE. The restricted machine-operator persona ' +
            '(`MECHANISATOR`) does not have it and is refused 403 \u2014 by design: completing work ' +
            'handed to an operator stays in \u0417\u0430\u0434\u0430\u0447\u0438, and filling in ' +
            'the register is not an operator action.',
        tags: ['Journal'],
        params: TenantParams,
        body: RecordDiaryTreatmentSchema,
        success: {
            status: 201,
            description: 'The handle, the counts, and whether this was a replay.',
            schema: RecordedTreatment,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/journal/activities',
        operationId: 'recordFarmActivity',
        summary: 'Record a non-chemical activity already carried out',
        description:
            'Pruning, cultivation or harvest \u2014 the activities «ДНЕВНИК НА СТОПАНСТВОТО» prints '
            + 'that apply no product (#2316). Recorded as DONE in one call, like a treatment: '
            + 'handing work to an operator stays in Задачи.\n\n'
            + '`Idempotency-Key` is the ACTIVITY HANDLE, exactly as it is the treatment handle on '
            + 'the route above. It is returned, so a client that lost the 201 can address what it '
            + 'wrote; the per-block keys are DERIVED from it, so a replay resolves on the handle '
            + 'rather than on any one of them.\n\n'
            + '**`SEED` is deliberately not accepted here.** Сеитба applies a seed product at a '
            + 'rate and belongs on `POST /journal/treatments`, where the form\u2019s «Продукт» column '
            + 'gets the sown variety \u2014 a cell this route would leave permanently empty (owner, '
            + '2026-10-25). `SPRAY` and `FERTILIZE` likewise: they carry a dose, a ЗЗР registration '
            + 'and a quarantine period this route has nowhere to put.\n\n'
            + '**No stock movement.** A bare activity has no product to deduct.\n\n'
            + '**Corrected through its OWN route** (#2373): `PUT '
            + '/journal/activities/{treatmentGroupId}/definition`. The treatment correction still '
            + 'refuses a bare handle with `NOT_A_TREATMENT`, because an activity has no product or '
            + 'dose for that route\u2019s form to prefill.\n\n'
            + 'An earlier version of this paragraph said the journal row\u2019s `mayCorrect` is '
            + '**false** for these. It never was: the flag is computed from authorship with no '
            + 'condition on the kind, so a farmer was told they could correct a pruning while the '
            + 'only correction route refused the handle. It is now true AND correct. «Изтрий» '
            + 'withdraws one through `DELETE /journal/treatments/{treatmentGroupId}`.',
        tags: ['Journal'],
        params: TenantParams,
        body: RecordFarmActivitySchema,
        success: {
            status: 201,
            description: 'The handle, the counts, and the harvest quantity when one was recorded.',
            schema: z
                .object({
                    treatmentGroupId: z.string().openapi({
                        description: 'The handle \u2014 the request\u2019s `Idempotency-Key` when it sent one.',
                    }),
                    tasks: z.number().int().openapi({ description: 'Field operations written \u2014 one per block.' }),
                    lines: z.number().int().openapi({
                        description:
                            'Register lines completed BY THIS CALL \u2014 so a replay returns `0`, '
                            + 'because nothing remained pending to mark.\n\n'
                            + '**Do not use this as a “did it save” check.** Use `parcelCount`, '
                            + 'which is replay-stable. Reading this one that way shows a farmer '
                            + 'that nothing saved when everything already had.',
                    }),
                    parcelCount: z.number().int().openapi({
                        description:
                            'Total register lines under this handle, whether this call wrote them '
                            + 'or a previous one did. Replay-stable, and the same meaning the '
                            + '`parcelCount` on `POST /journal/treatments` carries \u2014 which is why '
                            + 'it has that name.',
                    }),
                    occurredOn: z.string().openapi({ description: 'The recorded day, `YYYY-MM-DD`.' }),
                    harvestQuantityId: z.string().nullable().openapi({
                        description:
                            'The `LogQuantity` holding the harvest total, or `null` for any other '
                            + 'kind and for a harvest sent without `harvestKg`.',
                    }),
                })
                .openapi('RecordedFarmActivity'),
        },
        extraResponses: {
            ...codedErrorResponses({
                400:
                    'Shared with the treatments route, and keeping its prefix because the codes '
                    + 'describe the DATE, the PARCEL LIST and the AREA rather than a treatment: '
                    + '`TREATMENT_DATE_INVALID` (not a calendar day, or one that does not exist), '
                    + '`TREATMENT_DATE_IN_FUTURE`, `TREATMENT_NO_PARCELS`, '
                    + '`TREATMENT_AREA_EXCEEDS_PARCEL` (compared at the register\u2019s own дка '
                    + 'resolution, so typing back the displayed figure is accepted), and '
                    + '`REFERENCE_NOT_IN_TENANT` with `params.reference: parcels` \u2014 a 400 and not '
                    + 'a 404, so the refusal does not confirm the parcel exists in some other '
                    + 'tenant.\n\n'
                    + 'Specific to this route: `ACTIVITY_APPLIES_NO_INPUT` if a product or '
                    + 'fertiliser reaches the usecase for one of these kinds \u2014 refused rather '
                    + 'than dropped, because silently ignoring it would file a spraying as a '
                    + 'pruning in a regulated record. `HARVEST_NOT_RECORDED` if a harvest total was '
                    + 'sent but the completion wrote no journal entry to hang it on, which means '
                    + 'the activity itself did not complete; the caller is told rather than '
                    + 'receiving a success that recorded no quantity.',
            }),
        },
    });

    const FarmActivityDefinition = z
        .object({
            treatmentGroupId: z.string(),
            version: z.number().int().openapi({
                description:
                    'The GROUP\u2019s version, to be sent back as `If-Match` on a correction. `0` for '
                    + 'an activity recorded before the group row existed \u2014 the backfill starts at '
                    + '0 rather than claiming a version it never served.',
            }),
            kind: z.enum(['PRUNE', 'CULTIVATE', 'HARVEST']).openapi({
                description:
                    'The activity. NOT correctable \u2014 turning a резитба into a прибиране is a '
                    + 'different record, not a correction, which is why the request body has no '
                    + '`kind` field at all.',
            }),
            occurredOn: z.string().nullable().openapi({
                description:
                    'The farm day, from the first completed line. `null` when no line is marked yet, '
                    + 'so there is no day to show.',
            }),
            harvestKg: z.number().nullable().openapi({
                description:
                    'The one total for the activity, in kilograms. `null` on anything that is not a '
                    + 'HARVEST, and on a harvest whose total was never recorded or has been '
                    + 'cleared.\n\n'
                    + '`null` and `0` are different statements: `0` is a measured harvest of '
                    + 'nothing.',
            }),
            parcelCount: z.number().int().openapi({
                description: 'Register lines under this handle \u2014 one per parcel.',
            }),
            lines: z
                .array(
                    z.object({
                        parcelId: z.string(),
                        parcelName: z.string().nullable(),
                        locationId: z.string().nullable(),
                        treatedAreaHa: z.number().nullable(),
                    }),
                )
                .openapi({
                    description:
                        'The recorded parcels. **Correctable**: send the whole corrected set as '
                        + '`parcelIds`, with `parcels[].treatedAreaHa` to refine the areas \u2014 '
                        + 'including on parcels that were already there, so a mistyped hectare '
                        + 'figure is fixable too.',
                }),
        })
        .openapi('FarmActivityDefinition');

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/activities/{treatmentGroupId}/definition',
        operationId: 'getFarmActivityDefinition',
        summary: 'A recorded activity, for a correction to prefill',
        description:
            'The bare-activity counterpart of `GET /journal/treatments/{treatmentGroupId}/definition` '
            + '(#2373) \u2014 same shape, same ETag, different fields. An activity has no product, '
            + 'dose, pest or quarantine period, and the treatment route refuses a bare handle with '
            + '`NOT_A_TREATMENT` precisely because prefilling a correction form with an empty product '
            + 'invites a farmer to overwrite a real record with blanks.\n\n'
            + '**WRITE-gated**, like its treatment sibling: this answers 403 to someone who may see '
            + 'the activity in the journal but may not correct it, because the body is the whole '
            + 'record and its only purpose is to be edited and sent back. A client deciding whether '
            + 'to OFFER «Коригирай» should read the journal row\u2019s `mayCorrect` instead of '
            + 'probing this \u2014 and should ALSO gate on `kind`, since the two controls no longer '
            + 'take the same kinds (see the journal list\u2019s `kind`).\n\n'
            + 'The version travels both in the body and as a strong `ETag`.',
        tags: ['Journal'],
        params: TreatmentParams,
        success: { status: 200, description: 'The activity definition.', schema: FarmActivityDefinition },
        extraResponses: codedErrorResponses({
            400:
                '- `NOT_AN_ACTIVITY` \u2014 the handle names a record that APPLIES a product, so it '
                + 'is a treatment. Correct it through the treatment route, which carries the product '
                + 'fields this one does not.',
            404:
                '- `ACTIVITY_NOT_FOUND` \u2014 no activity was recorded under that handle.',
            409:
                '- `ACTIVITY_MIXED_AUTHORSHIP` \u2014 recorded by more than one person, so it cannot '
                + 'be corrected as a whole. **Binds administrators too**: an activity nobody solely '
                + 'authored has no creator for the edit rule to admit.',
        }),
    });

    const FarmActivityCorrectionEntry = z
        .object({
            // `.datetime()` so a generated client gets a date rather than a bare
            // string (#1391). Free: `format` is none of the classes
            // `openapi-breaking.ts` scores, and these schemas are
            // registration-only — never `.parse()`d, so nothing starts
            // validating.
            correctedAt: z.string().datetime(),
            correctedBy: z.string().nullable().openapi({
                description:
                    'The actor\u2019s DISPLAY NAME, resolved per read \u2014 not a user id. `null` when '
                    + 'the correction was filed by a job with no actor, or the account has since '
                    + 'been removed: the record says a correction happened and declines to name '
                    + 'someone it cannot name, rather than printing an opaque id into '
                    + '«\u041a\u043e\u0440\u0438\u0433\u0438\u0440\u0430\u043d\u043e \u043e\u0442 \u2026».',
            }),
            changedFields: z.array(z.string()).openapi({
                description:
                    'Which fields this correction changed \u2014 `occurredOn`, `harvestKg`. The request '
                    + 'field names, so a client can label the change without parsing prose.',
            }),
            previous: FarmActivityDefinition.nullable().openapi({
                description:
                    'The WHOLE definition as it stood before this correction, not a diff: a diff '
                    + 'needs the reader to already hold the state it was a diff against, and the '
                    + 'point of the record is that the state is gone.\n\n'
                    + '**This is the one field that differs from the treatments trail**, which '
                    + 'carries a `TreatmentDefinition` here. Everything else in the envelope is '
                    + 'identical, and served by the same reader \u2014 which is why there are two '
                    + 'paths rather than one endpoint answering with either shape.',
            }),
        })
        .openapi('FarmActivityCorrectionEntry');

    const FarmActivityCorrectionTrail = z
        .object({
            treatmentGroupId: z.string(),
            version: z.number().int().openapi({
                description:
                    'The activity\u2019s CURRENT version, so a client holding an older one can tell '
                    + 'its trail is stale without a second read.',
            }),
            corrections: z.array(FarmActivityCorrectionEntry).openapi({
                description:
                    'Newest first, capped at 50. Empty for an activity nobody has corrected \u2014 '
                    + 'which is what a client should check before showing '
                    + '«\u041a\u043e\u0440\u0438\u0433\u0438\u0440\u0430\u043d\u043e \u043d\u0430 \u2026».',
            }),
        })
        .openapi('FarmActivityCorrectionTrail');

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/activities/{treatmentGroupId}/corrections',
        operationId: 'getFarmActivityCorrections',
        summary: 'A bare activity\u2019s correction history',
        description:
            'Every correction filed against a field activity, newest first, each with when, who, '
            + 'which fields changed and the whole definition as it stood before (#2373).\n\n'
            + '**The same ENVELOPE as the treatments trail**, field for field \u2014 one '
            + '`readCorrectionTrail` serves both, so they cannot drift \u2014 with `previous` holding '
            + 'a `FarmActivityDefinition` instead of a `TreatmentDefinition`. That one difference is '
            + 'the reason there are two paths: `TreatmentCorrection` is ONE table and an '
            + 'activity\u2019s handle already upserts a `TreatmentGroup`, so a single endpoint would '
            + 'answer with either shape and nothing for a client to discriminate on.\n\n'
            + 'Refusals are exact complements of the treatments trail\u2019s: a bare handle there is '
            + '`NOT_A_TREATMENT`, a treatment handle here is `NOT_AN_ACTIVITY`. So the rule stays '
            + 'ONE rule across the prefill, the correction and the history \u2014 gate the control on '
            + '`mayCorrect`, pick the address by `kind`.\n\n'
            + '**READ-gated, where `./definition` is WRITE-gated**, and the difference is the point: '
            + 'the trail exists so an inspector can see '
            + '«\u041a\u043e\u0440\u0438\u0433\u0438\u0440\u0430\u043d\u043e \u043d\u0430 \u2026 \u043e\u0442 \u2026» and what the record said before, and '
            + 'an inspector is precisely who the prefill\u2019s 403 is for. No new class of fact '
            + 'reaches a reader: every `previous` describes the same activity they are already '
            + 'looking at.\n\n'
            + '`404` `ACTIVITY_NOT_FOUND` for an unknown handle. Existence is established from the '
            + 'RECORD, not from the trail: a handle with no corrections and one never used both '
            + 'have an empty trail, and answering `200` with `corrections: []` to the second would '
            + 'confirm an activity that is not there.',
        tags: ['Journal'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'The activity\u2019s corrections, newest first.',
            schema: FarmActivityCorrectionTrail,
        },
        extraResponses: codedErrorResponses({
            400:
                '- `NOT_AN_ACTIVITY` \u2014 the handle names a record that APPLIES a product, so it '
                + 'is a treatment. Its history is at '
                + '`/journal/treatments/{treatmentGroupId}/corrections`.',
            404: '- `ACTIVITY_NOT_FOUND` \u2014 no activity under that handle.',
        }),
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/journal/activities/{treatmentGroupId}/definition',
        operationId: 'correctFarmActivity',
        summary: 'Correct a recorded activity',
        description:
            'Owner approved a correction route for резитба, обработка на почвата and прибиране on '
            + '2026-10-25 (#2373). Before it, the journal row\u2019s `mayCorrect` already said these '
            + 'were correctable while the only correction route refused the handle.\n\n'
            + '**Corrects the DAY, the PARCEL SET and, for a harvest, the TOTAL.** Not the kind '
            + 'and not the title, each absent for its own reason, recorded on the request schema '
            + 'rather than left to be discovered. The title in particular would not reach the '
            + 'farmer: a bare activity\u2019s journal title is SERVER-composed from the kind and the '
            + 'parcel, so a corrected `Task.title` would change nothing in «Дневник».\n\n'
            + '**A parcel in a block the activity never covered is ACCEPTED** (owner, 2026-10-26) '
            + 'and the server mints that block\u2019s task \u2014 unlike the treatment correction, whose '
            + 'refusal rests on the БАБХ register printing one table per block. Activities are not '
            + 'in that register, and the whole-farm diary prints ONE row per activity summing its '
            + 'parcels\u2019 areas, so a new block changes nothing about the document.\n\n'
            + '**The harvest total follows the record, not the row it sits on.** It is stored on '
            + 'one line\u2019s journal entry, and dropping that parcel deletes the entry \u2014 which '
            + 'cascades the quantity. So a correction that changes the parcel set rewrites the '
            + 'total onto the surviving canonical entry, exactly once: dropping a parcel never '
            + 'costs a farmer a yield they measured.\n\n'
            + 'Every field optional, and an absent field is not a change \u2014 so sending the same '
            + 'body twice leaves ONE correction on the record, because the second send finds nothing '
            + 'changed and writes nothing at all. No version bump either, so an `If-Match` another '
            + 'client holds stays valid.\n\n'
            + '`If-Match` carries the GROUP version, not a line version: a correction touches every '
            + 'recorded line, so there is no stable tuple of row versions to send back. '
            + 'Present-but-unparseable is a 400; ABSENT is allowed through unguarded, matching every '
            + 'other versioned route here \u2014 the loss that admits is a last-write-wins overwrite '
            + 'between two simultaneous editors, recoverable from the correction trail, which stores '
            + 'the whole previous definition.\n\n'
            + '**Nothing here reaches a regulated document.** Bare activities are excluded from the '
            + 'БАБХ register, so unlike the treatment correction this cannot alter a form a farmer '
            + 'signs. No stock moves either, in either direction.',
        tags: ['Journal'],
        params: TreatmentParams,
        body: CorrectFarmActivitySchema,
        success: {
            status: 200,
            description: 'The corrected definition, with the bumped version in the body and the ETag.',
            schema: FarmActivityDefinition,
        },
        extraResponses: codedErrorResponses({
            400:
                '- `HARVEST_TOTAL_NOT_APPLICABLE` \u2014 `harvestKg` was sent on an activity that is '
                + 'not a HARVEST. Refused rather than ignored: a quantity silently dropped is a '
                + 'farmer believing they recorded a yield they did not.\n'
                + '- `ACTIVITY_CORRECTION_WOULD_EMPTY` \u2014 the set removes every parcel and adds '
                + 'none. That is a withdrawal: it has its own route, its own audit event, and it '
                + 'RELEASES the handle so it stays resumable. Use '
                + '`DELETE /journal/treatments/{treatmentGroupId}`.\n'
                + '- `REFERENCE_NOT_IN_TENANT` \u2014 a parcel of another farm, or one in no block. '
                + 'The id is NOT echoed back: a refusal naming it would confirm the row exists in '
                + 'someone else\u2019s tenant.\n'
                + '- `ACTIVITY_CORRECTION_BLOCK_UNRESOLVED` \u2014 an added parcel could not be placed '
                + 'in a block. Unreachable through this route; asserted rather than assumed, '
                + 'because silently skipping a parcel would answer 200 to a correction that did '
                + 'not happen.\n'
                + '- `TREATMENT_DATE_INVALID` / `TREATMENT_DATE_IN_FUTURE` \u2014 the same day parser '
                + 'as the treatments route, so the codes keep its prefix. The prefix is the '
                + 'code\u2019s NAME, not a claim that this is a treatment.\n'
                + '- `NOT_AN_ACTIVITY` \u2014 as on the read above.\n'
                + '- `HARVEST_NOT_RECORDED` \u2014 a total was sent for a harvest whose completion '
                + 'wrote no journal entry, so there is nowhere to hang it.',
            404: '- `ACTIVITY_NOT_FOUND` \u2014 no activity under that handle.',
            409:
                '- `ACTIVITY_MIXED_AUTHORSHIP` \u2014 as on the read above.\n'
                + '- a stale `If-Match`: someone else corrected it while this editor was open. '
                + 'Reopen to see the current values.\n\n'
                + `A dropped parcel deletes its entry. ${HARVEST_STAYS_409}`,
        }),
    });


    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}',
        operationId: 'getDiaryTreatment',
        summary: 'Look a recorded treatment up by its handle',
        description:
            'Answers whether a treatment was recorded under this handle, and in what state.\n\n' +
            '**This exists because the write replays a reused key without comparing the body.** A save ' +
            'whose response is lost, followed by an edit, goes out under a NEW key and writes a SECOND ' +
            'treatment if the first had landed. Asking whether the earlier handle exists is the only ' +
            'way a client can tell, so read this before re-sending an edited treatment under a fresh ' +
            'key.\n\n' +
            'Three answers, and a client needs all three:\n\n' +
            '| answer | meaning | what to do |\n' +
            '| --- | --- | --- |\n' +
            '| `404` `TREATMENT_NOT_FOUND` | nothing landed | write afresh |\n' +
            '| `200` `complete: true` | fully recorded | do not write again |\n' +
            '| `200` `complete: false` | PARTLY recorded \u2014 see `completedCount` | retry on the SAME handle; the write finishes the rest |\n\n' +
            '**`complete` counts DONE lines, not lines.** A line is created pending and marked DONE ' +
            'afterwards, and the mark is what writes the \u0414\u041d\u0415\u0412\u041d\u0418\u041a entry \u2014 so a treatment ' +
            'whose lines all exist but are unmarked is in the register nowhere. Any failure during ' +
            'marking leaves earlier blocks recorded and later ones not, which is the partial state ' +
            'this answer exists for.\n\n' +
            'Treating it as a 404 writes a duplicate treatment; treating it as an ordinary 200 ' +
            'reports a compliance record the register does not have.\n\n' +
            'The handle is a PATH segment and not a query parameter on purpose: iOS writes the full ' +
            'URL including the query string to the device log, unsuppressably.',
        tags: ['Journal'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'The treatment, including whether it is complete.',
            schema: TreatmentSummary,
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}',
        operationId: 'deleteDiaryTreatment',
        summary: 'Withdraw a recorded treatment',
        description:
            'Removes a treatment as a whole — its tasks, its ДНЕВНИК entries and the register ' +
            'rows they print (#1777, widened by #2175).\n\n' +
            'It serves two cases. A treatment that cannot be FINISHED: the write is resumable ' +
            'rather than atomic, so re-sending the same handle completes a partly-recorded one — ' +
            'and if the cause of the failure REPEATS, every retry fails identically and the ' +
            'farmer is left with a treatment that will neither complete nor go away. And a ' +
            'treatment recorded in ERROR, complete or not.\n\n' +
            '**It ERASES the WHOLE treatment, including register entries already written** ' +
            'for the lines that did complete. The rows are physically deleted — tasks, their ' +
            'journal entries, and the `OperationParcel` register lines that cascade with them. ' +
            'Nothing remains beyond the audit event.\n\n' +
            'Three rulings in ten days, each reversing part of the last, so the history is ' +
            'worth stating: 2026-10-15 made this route ADMIN-only and INCOMPLETE-only; ' +
            '2026-10-22 reversed both, defensible then because the delete was SOFT and ' +
            'restorable; 2026-10-24 removed «Кошче» entirely — "what\'s deleted is deleted" — ' +
            'which removed the very property that justified the wider door. The door stays ' +
            'wide and the safety net is gone, deliberately.\n\n' +
            'The journal entries are deleted EXPLICITLY, not by cascade. ' +
            '`LogEntry.operationParcel` is an optional relation with no `onDelete`, so Prisma ' +
            'defaults it to SET NULL: without the explicit delete every entry would survive ' +
            'with a null `operationParcelId`, still live and still listed.\n\n' +
            '| answer | meaning |\n' +
            '| --- | --- |\n' +
            '| `200` | withdrawn — the body reports how many tasks, entries and lines it touched |\n' +
            '| `404` `TREATMENT_NOT_FOUND` | no treatment under that handle, or it was already withdrawn |\n' +
            '| `403` `TREATMENT_DELETE_NOT_PERMITTED` | not the treatment\'s creator and not a farm admin |\n' +
            '| `409` `TREATMENT_MIXED_AUTHORSHIP` | recorded by more than one person, so it cannot be corrected or withdrawn as a whole \u2014 admins included |\n' +
            '| `409` `JOURNAL_HARVEST_HAS_LOT` / `JOURNAL_HARVEST_WITHDRAWN` | a harvest in it has given stock out, so it stays |\n\n' +
            'Afterwards the handle stops resolving — this `GET` and `.../farm-record` both ' +
            'answer `404`. There is no deleted-treatment listing and no restore: both routes ' +
            'were removed with «Кошче».\n\n' +
            'The handle is released for EVERY treatment now, complete or not. It used to be ' +
            'released only for an incomplete one, because a soft-deleted row still occupied ' +
            '`@@unique([tenantId, clientMutationId])` while the replay lookup filtered it out — ' +
            'and keeping it on a complete treatment mattered only so a restore could be exact. ' +
            'A deleted row occupies no key and there is no restore, so both halves of that rule ' +
            'are gone.\n\n' +
            'Unfinished lines move to `SKIPPED` rather than being deleted, because ' +
            '`OperationParcel` has no soft-delete column and the completion pass already ' +
            'refuses to touch that state.',
        tags: ['Journal'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'Withdrawn, with what it touched.',
            schema: z
                .object({
                    treatmentGroupId: z.string(),
                    tasks: z.number().int().openapi({ description: 'Tasks soft-deleted — one per block.' }),
                    entries: z.number().int().openapi({ description: 'ДНЕВНИК entries withdrawn.' }),
                    // This said "Unfinished lines moved to SKIPPED", which was
                    // true before the 2026-10-24 "what's deleted is deleted"
                    // ruling and false after it. `OperationParcel` carries no
                    // `deletedAt` column at all, so there is no soft state for
                    // a line to be in — Prisma refuses the filter outright,
                    // which is how the staleness surfaced. The operation's own
                    // description has said "physically deleted" throughout, so
                    // this one field contradicted the text above it.
                    //
                    // The history stays HERE rather than in the description: a
                    // client reading the generated docs needs to know what the
                    // number counts, not which ruling changed it.
                    lines: z.number().int().openapi({
                        description:
                            'Register lines REMOVED \u2014 hard-deleted, not moved to `SKIPPED`. '
                            + 'The count is of rows that no longer exist.',
                    }),
                })
                .openapi('AbandonedTreatment'),
        },
        extraResponses: {
            ...codedErrorResponses({
                403:
                    '`TREATMENT_DELETE_NOT_PERMITTED` when the caller is neither the person who '
                    + 'recorded the treatment nor a farm administrator \u2014 the same rule as the '
                    + 'correction.',
                409:
                    '`TREATMENT_MIXED_AUTHORSHIP` when the handle carries tasks written by more than '
                    + 'one person, which binds administrators too: "who may withdraw this" has no '
                    + 'single answer once a handle has been reused across people.\n\n'
                    + 'Declared because a client reads `responses` rather than prose (#1391): both '
                    + 'codes were named in this operation\u2019s text while the operation declared '
                    + 'neither status, so a generated client could not tell this 409 from a '
                    + '`STALE_DATA` one and treated every conflict as a stale edit.\n\n'
                    + HARVEST_STAYS_409,
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}/definition',
        operationId: 'getDiaryTreatmentDefinition',
        summary: 'A recorded treatment\u2019s full definition, for a correction to prefill',
        description:
            '**400 `NOT_A_TREATMENT`** when the handle names a BARE ACTIVITY \u2014 pruning, '
            + 'cultivation or harvest (#2316). Such a record has no product, dose or quarantine '
            + 'period, and those are the only fields a correction edits, so there is nothing here '
            + 'to prefill. Gate the correction control on the row\u2019s `kind` rather than '
            + 'discovering it from this response.\n\n'
            + 'Every field of the treatment as it was recorded, plus the GROUP version to send back as '
            + '`If-Match` on the correction (#2172).\n\n'
            + '**A sub-resource rather than fields on `GET ../`.** That one is the summary the journal '
            + 'detail view reads \u2014 it takes ONE line and selects `completedAt` and `phenophase`. '
            + 'Widening it would put every parcel, every treated area, the product, the dose and both '
            + 'units on the payload of every journal detail read, for the one caller about to open a '
            + 'correction form.\n\n'
            + '**This is a WRITE-gated read**, in this order: `canWrite`, then SINGLE AUTHORSHIP, then '
            + 'creator-or-admin. So a reader who can see the treatment in the journal gets `403` here. '
            + 'That is deliberate \u2014 the body is the whole record and its only purpose is to be '
            + 'edited and sent back.\n\n'
            + '`409` `TREATMENT_MIXED_AUTHORSHIP` when the handle carries tasks written by more than '
            + 'one person: there is then no single creator for the permission rule to admit, and that '
            + 'binds admins too. The same refusal the withdrawal raises, for the same reason.\n\n'
            + '`404` `TREATMENT_NOT_FOUND` for an unknown handle AND for a handle whose tasks exist '
            + 'with no lines \u2014 the stranded shape a partial write leaves. There is no definition to '
            + 'correct, and saying so beats returning a shell the form would fill with defaults and '
            + 'save as if it were the record.\n\n'
            + '**Do not probe this to decide whether to OFFER the control.** The journal list already '
            + 'carries a server-computed `mayDelete` over the same population and the edit rule is the '
            + 'same creator-or-admin test; offering a control that 403s is worse than an absent one.\n\n'
            + 'The handle is a PATH segment rather than a query parameter: iOS writes the full URL '
            + 'including the query string to the device log, unsuppressably.',
        tags: ['Journal'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'The treatment\u2019s complete definition and its group version.',
            schema: TreatmentDefinition,
        },
        extraResponses: {
            ...codedErrorResponses({
                403:
                    '`error.code` is `TREATMENT_EDIT_NOT_PERMITTED` when the caller is neither the '
                    + 'person who recorded the treatment nor a farm administrator. The same rule as the '
                    + 'withdrawal, deliberately: a correction must not be easier to make than a '
                    + 'removal.',
            }),
        },
    }),
    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}/definition',
        operationId: 'correctDiaryTreatment',
        summary: 'Correct a recorded treatment',
        description:
            '**400 `NOT_A_TREATMENT`** when the handle names a bare activity rather than a '
            + 'treatment (#2316): there is no product or dose to correct, and the correction trail '
            + 'records changes to exactly those fields.\n\n'
            + 'Corrects a treatment already in the \u0414\u041d\u0415\u0412\u041d\u0418\u041a, atomically across every block it '
            + 'touched (#2172). One transaction writes the tasks, the register lines, the journal '
            + 'entries\u2019 day, a `TreatmentCorrection` trail row and the group version bump \u2014 so a '
            + 'correction that fails leaves the treatment exactly as it was.\n\n'
            + '**What is corrected**: `title`, `applicationTechnique`, `targetNote`, '
            + '`quarantinePeriodDays`, `phenophase`, `startTime`, `occurredOn`, `productItemId`, `doseValue`, '
            + '`doseUnitId`, `waterRateValue`, `waterRateUnitId`, and the per-parcel '
            + '`treatedAreaHa` inside `parcels`.\n\n'
            + 'The last five and the treated area all feed the quantity each journal entry '
            + 'records, so a correction **recomputes that entry** through '
            + '`recordedAppliedQuantity` \u2014 the same function `recordInputApplication` used to '
            + 'write it (#2289). Without that, the \u0414\u043d\u0435\u0432\u043d\u0438\u043a would print the quantity of the dose '
            + 'that was replaced, beside the corrected dose, in the same record. A corrected '
            + 'PRODUCT also recomposes the entry\u2019s title \u2014 but only where the title is still '
            + 'the one this app composed, so a farmer who retyped their own is not overwritten.\n\n'
            + '**The parcel list is the SET**, not a patch: a parcel absent from `parcels` is '
            + 'DROPPED and one not already on the treatment is ADDED. A dropped parcel loses its '
            + 'register line AND its journal entry together \u2014 `LogEntry.operationParcel` declares '
            + 'no `onDelete`, so Prisma would SET NULL and leave the entry live, listed and '
            + 'printed. An added parcel gets a row and then goes through the same completion path '
            + 'the original lines took, so it carries the journal entry, the audit event and the '
            + '\u0411\u0410\u0411\u0425 conditions snapshot the register reads for the applicator\u2019s certificates \u2014 '
            + 'without which it would print beside its siblings with a blank applicator. A block '
            + 'left with no lines is soft-deleted and its idempotency key released.\n\n'
            + '**Two shapes are refused.** `400` `TREATMENT_CORRECTION_WOULD_EMPTY` for a list '
            + 'that removes every parcel \u2014 that is a withdrawal wearing a correction\u2019s clothes, '
            + 'and the withdrawal has its own route, permission and audit event, and releases the '
            + 'handle so it stays resumable. `400` `TREATMENT_CORRECTION_NEW_BLOCK` for a parcel '
            + 'in a block this treatment never recorded \u2014 on principle rather than for want of a '
            + 'mechanism: the \u0414\u041d\u0415\u0412\u041d\u0418\u041a prints one table per block, so a block that was never '
            + 'recorded is a treatment that was never recorded, and recording it as its own is '
            + 'the honest shape.\n\n'
            + 'An unchanged list is accepted, so a client may send the whole definition back on '
            + 'every save. #1352 is why \u2014 an unconditional refusal of a field the editor always '
            + 'sends broke every farm-profile save from the owner\u2019s phone.\n\n'
            + 'A correction raises the SAME refusals recording would: `REFERENCE_NOT_IN_TENANT` for '
            + 'a product that is not this farm\u2019s (a `400` that does not confirm the row exists '
            + 'elsewhere) or a unit that does not exist, `PRODUCT_IS_SAMPLE_ARCHETYPE` for a sample '
            + 'product, `TREATMENT_AREA_EXCEEDS_PARCEL` for a treated area larger than its parcel, '
            + 'and `TREATMENT_WATER_RATE_INCOMPLETE` for a value without its unit or a unit without '
            + 'its value. A correction must not be a way to put a value into the register that '
            + 'recording it would have refused.\n\n'
            + '**A correction that changes nothing writes nothing** \u2014 no version bump, no trail '
            + 'row, `200` with the definition unchanged. The editor saves the whole form, so a save '
            + 'with no edits is the common case, and it must not invalidate every other client\u2019s '
            + '`If-Match` or file a row asserting that a farmer altered a regulated record.\n\n'
            + '**The warehouse follows the record.** On a farm that deducts from its diary (it has '
            + 'a first day of the warehouse), a corrected product, quantity, day or parcel gives the '
            + 'old use back and takes the new one, in the same transaction. A title or a note moves '
            + 'nothing. On any other farm no stock moves. `GET /journal/treatments/{treatmentGroupId}` '
            + 'says in `stock` what the record holds now.\n\n'
            + 'Gated exactly as the prefill is: `canWrite`, then SINGLE AUTHORSHIP '
            + '(`409 TREATMENT_MIXED_AUTHORSHIP`), then creator-or-admin '
            + '(`403 TREATMENT_EDIT_NOT_PERMITTED`). A blank `title` is `400` '
            + '`TREATMENT_TITLE_REQUIRED`: the column is NOT NULL, so clearing it would be a database '
            + 'error on a field the form lets you empty.',
        tags: ['Journal'],
        params: TreatmentParams,
        headers: z.object({
            'If-Match': z
                .string()
                .optional()
                .openapi({
                    description:
                        'The `version` you last read from `GET ./definition` \u2014 as a bare integer '
                        + '(`5`) or a strong entity-tag (`"5"`), both accepted, which is what the '
                        + '`ETag` on that response already sends back verbatim. Unlike the '
                        + 'field-operations lock, the quoted form IS parsed here (#1182).\n\n'
                        + 'ABSENT skips the precondition entirely \u2014 last-write-wins, matching every '
                        + 'other versioned route. PRESENT-but-unreadable is a `400`, never a '
                        + 'fall-through: `IF_MATCH_EMPTY`, `IF_MATCH_WEAK_TAG` or '
                        + '`IF_MATCH_MALFORMED`. A caller who sent the header meant to send a '
                        + 'version, and guessing on their behalf is how a lost update happens '
                        + 'quietly.\n\n'
                        + 'The precondition is on the GROUP version, not a line version: a '
                        + 'correction writes every line and the set of lines is itself correctable '
                        + 'later, so there is no stable tuple of row versions to echo back.',
                    example: '"3"',
                }),
        }),
        body: CorrectDiaryTreatmentSchema,
        success: {
            status: 200,
            description:
                'The corrected definition, with `version` already incremented. The response also '
                + 'carries it as an `ETag`, so the next correction needs no extra read.',
            schema: TreatmentDefinition,
        },
        extraResponses: {
            ...codedErrorResponses({
                403:
                    '`error.code` is `TREATMENT_EDIT_NOT_PERMITTED` when the caller is neither the '
                    + 'person who recorded the treatment nor a farm administrator \u2014 the same rule '
                    + 'as the withdrawal, deliberately: a correction must not be easier to make than '
                    + 'a removal.',
                409:
                    '`TREATMENT_MIXED_AUTHORSHIP` when the handle carries tasks written by more than '
                    + 'one person, which binds admins too. `STALE_DATA` when `If-Match` named a '
                    + 'version that is no longer current \u2014 someone else corrected the treatment '
                    + 'while this editor was open. The previous state is recoverable from the '
                    + '`TreatmentCorrection` trail either way.\n\n'
                    + `A dropped parcel deletes its entry. ${HARVEST_STAYS_409}`,
            }),
        },
    }),
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}/corrections',
        operationId: 'getDiaryTreatmentCorrections',
        summary: 'A treatment\u2019s correction history',
        description:
            'Every correction filed against a treatment, newest first, each with when, who, which '
            + 'fields changed and the whole definition as it stood before (#2172).\n\n'
            + '**This is a READ gate, where `./definition` is a WRITE gate \u2014 and that difference is '
            + 'the point.** The prefill requires `canWrite` then creator-or-admin, because its body '
            + 'exists to be edited. The owner asked that a corrected entry show '
            + '«\u041a\u043e\u0440\u0438\u0433\u0438\u0440\u0430\u043d\u043e \u043d\u0430 \u2026 \u043e\u0442 \u2026» with the previous values readable for an INSPECTOR, and an '
            + 'inspector is precisely who the prefill\u2019s 403 is for. Sharing that gate would hide '
            + 'the trail from its audience, so this one is `canRead`: anyone who can see the '
            + 'treatment in the journal can see that it was corrected and what it said before.\n\n'
            + 'No new class of fact reaches a reader. Every `previous` is a definition of the same '
            + 'treatment they are already looking at; the new fact is that a value used to be '
            + 'different, which is what the record exists to state.\n\n'
            + '**Its own path rather than fields on `./definition`**, for two reasons beyond the '
            + 'gate: the trail is unbounded where a definition is one object, so folding it in '
            + 'would put a growing list on every correction prefill \u2014 and a client showing '
            + '«\u041a\u043e\u0440\u0438\u0433\u0438\u0440\u0430\u043d\u043e \u043d\u0430 \u2026» on a journal row needs the trail without wanting an editor.\n\n'
            + '`404` `TREATMENT_NOT_FOUND` for an unknown handle. Existence is established from the '
            + 'TASKS, not from the trail: a handle with no corrections and a handle that was never '
            + 'used both have an empty trail, and answering `200` with `corrections: []` to the '
            + 'second would confirm a treatment that is not there.\n\n'
            + '`400` `NOT_A_TREATMENT` for a BARE ACTIVITY handle (#2373). Activities write their '
            + 'trail to the same table, so without this gate the route would answer with `previous` '
            + 'holding a `FarmActivityDefinition` under a contract promising a '
            + '`TreatmentDefinition` \u2014 two shapes on one path with nothing to discriminate on. '
            + 'Read an activity\u2019s history from '
            + '`/journal/activities/{treatmentGroupId}/corrections`, whose envelope is IDENTICAL: '
            + 'one reader serves both, so they cannot drift.',
        tags: ['Journal'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'The treatment\u2019s corrections, newest first.',
            schema: TreatmentCorrectionTrail,
        },
        extraResponses: codedErrorResponses({
            400:
                '- `NOT_A_TREATMENT` \u2014 the handle names a bare field activity. Its history is '
                + 'at `/journal/activities/{treatmentGroupId}/corrections`.',
        }),
    }),
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}/spray-record',
        operationId: 'getTreatmentSprayRecord',
        summary: 'One spraying as the file of Regulation (EU) 2023/564',
        description:
            'The rows this spraying has in the year’s file (`GET /reports/spray-records?format=csv`), one for each product and field, with the same Bulgarian headings. Opens in Excel. Offer it for a spraying only.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Journal', 'Farm records'],
        params: TreatmentParams,
        success: { status: 200, description: 'The file.', content: { 'text/csv': z.string() } },
        extraResponses: codedErrorResponses({
            404: '`TREATMENT_NOT_FOUND` when no finished spraying is under the handle: a fertilising, a sowing and other work are in no such file.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}/farm-record',
        operationId: 'getTreatmentFarmRecord',
        summary: 'The \u0414\u041d\u0415\u0412\u041d\u0418\u041a pages for one treatment',
        description:
            'The \u041f\u0440\u0438\u043b\u043e\u0436\u0435\u043d\u0438\u0435 1 document limited to ONE treatment, across every block it ' +
            'touched: the farm header, a field header strip for each TREATED parcel, and only ' +
            'this treatment\u2019s rows. Produced by the same gatherer and the same renderer as the ' +
            'per-block register, so the layout is identical and the document can be certified.\n\n' +
            '**Bytes inline.** 200 `application/pdf` with a `Content-Disposition` filename \u2014 no ' +
            'job, no URL to poll, nothing persisted. Check for `%PDF` and open it.\n\n' +
            'A GET where its per-block sibling is a POST, because the handle is this document\u2019s ' +
            'only input and there is nothing to send. The handle is a PATH segment rather than a ' +
            'query parameter: iOS writes the full URL including the query string to the device ' +
            'log, unsuppressably.\n\n' +
            'The farm header\u2019s block line is EMPTY, deliberately. A treatment spans blocks, so ' +
            'there is no one block to head the document with, and each field strip names its own ' +
            '\u2014 which is where the paper form puts it. Printing the first of several would be ' +
            'wrong and would look right.\n\n' +
            'The observations section prints BLANK: the issue asks for only this entry\u2019s rows, ' +
            'and an observation is a different entry.\n\n' +
            '`404` `TREATMENT_NOT_FOUND` when the handle has no recorded lines \u2014 not an empty ' +
            'register, which is indistinguishable from a real document whose treatment recorded ' +
            'nothing, and a farmer cannot tell which they are holding.\n\n' +
            'Node runtime, 60s budget.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Journal', 'Farm records'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'The treatment\u2019s \u0414\u041d\u0415\u0412\u041d\u0418\u041a pages as PDF bytes.',
            content: { 'application/pdf': TreatmentPdfBody },
        },
        extraResponses: {
            ...codedErrorResponses({
                404:
                    '`TREATMENT_NOT_FOUND` when the handle names nothing.\n\n'
                    + '`NOT_IN_BABH_REGISTER` when it names a SOWING (#2316). The record EXISTS and '
                    + 'prints in «ДНЕВНИК НА СТОПАНСТВОТО»; it is only THIS register that excludes it, '
                    + 'because the form covers «РАСТИТЕЛНОЗАЩИТНИ МЕРОПРИЯТИЯ И ТОРЕНЕ» and a sowing is '
                    + 'neither.\n\n'
                    + 'Two codes rather than one, because reporting a sowing as `TREATMENT_NOT_FOUND` '
                    + 'would be a false statement about real data and would send a client looking for '
                    + 'a write that did not fail. `NOT_A_TREATMENT` would be wrong too: сеитба goes '
                    + 'through the treatments route precisely because it applies a product.',
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/activities/{treatmentGroupId}/campaign-diary',
        operationId: 'getActivityCampaignDiary',
        summary: 'One activity\u2019s page of \u00ab\u0414\u043d\u0435\u0432\u043d\u0438\u043a \u043d\u0430 \u0441\u0442\u043e\u043f\u0430\u043d\u0441\u0442\u0432\u043e\u0442\u043e\u00bb',
        description:
            'The \u00ab\u0414\u041d\u0415\u0412\u041d\u0418\u041a \u041d\u0410 \u0421\u0422\u041e\u041f\u0410\u041d\u0421\u0422\u0412\u041e\u0422\u041e\u00bb register limited to ONE recorded activity \u2014 ' +
            'cultivation, pruning, sowing or harvest. Same gatherer and same renderer as the ' +
            'campaign-wide document at `POST /reports/campaign-diary`, so this is one PAGE of ' +
            'that register rather than a second document: one row for the activity, summed ' +
            'across the blocks actually worked.\n\n' +
            '**This is NOT `.../farm-record`, and the difference is the document.** That route ' +
            'serves \u041f\u0440\u0438\u043b\u043e\u0436\u0435\u043d\u0438\u0435 1 \u043a\u044a\u043c \u0437\u0430\u043f\u043e\u0432\u0435\u0434 \u0420\u0414 11-3194/31.12.2021, whose core table is ' +
            '\u041f\u0420\u041e\u0412\u0415\u0414\u0415\u041d\u0418 \u0425\u0418\u041c\u0418\u0427\u041d\u0418 \u041e\u0411\u0420\u0410\u0411\u041e\u0422\u041a\u0418 \u2014 keyed on \u0432\u0440\u0435\u0434\u0438\u0442\u0435\u043b, the \u041f\u0420\u0417 product, \u0434\u043e\u0437\u0430 and ' +
            '\u043a\u0430\u0440\u0430\u043d\u0442\u0438\u043d\u0435\u043d \u0441\u0440\u043e\u043a. A cultivation has no row in it. That is why the treatment route ' +
            'already answers `NOT_IN_BABH_REGISTER` for a sowing and says the record ' +
            '"prints in \u00ab\u0414\u041d\u0415\u0412\u041d\u0418\u041a \u041d\u0410 \u0421\u0422\u041e\u041f\u0410\u041d\u0421\u0422\u0412\u041e\u0422\u041e\u00bb" \u2014 this is the route that prints it, ' +
            'per record, so that pointer is now something a client can follow.\n\n' +
            '**Bytes inline.** 200 `application/pdf` with a `Content-Disposition` filename \u2014 ' +
            'no job, no URL to poll, nothing persisted. Check for `%PDF` and open it. ' +
            'A4 LANDSCAPE, matching the campaign-wide document exactly: nine columns do not fit ' +
            'portrait, and a reader filing both must not get two orientations of one register.\n\n' +
            'A GET where the campaign-wide sibling is a POST, because the handle is this ' +
            'document\u2019s only input. The handle is a PATH segment rather than a query ' +
            'parameter: iOS writes the full URL including the query string to the device log, ' +
            'unsuppressably.\n\n' +
            'The page prints the campaign the work FALLS IN, derived from the activity\u2019s own ' +
            'date \u2014 an activity carries no campaign label, and a blank header cell on a filed ' +
            'document is worse than a derived one.\n\n' +
            'Unmarked parcels of a two-step treatment are COUNTED, not hidden: they arrive as ' +
            '`skippedIncomplete` and the document states what it omitted.\n\n' +
            'Node runtime, 60s budget \u2014 one activity is a handful of rows, so it needs none of ' +
            'the campaign route\u2019s 120s.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Journal', 'Farm records'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'The activity\u2019s page of \u00ab\u0414\u043d\u0435\u0432\u043d\u0438\u043a \u043d\u0430 \u0441\u0442\u043e\u043f\u0430\u043d\u0441\u0442\u0432\u043e\u0442\u043e\u00bb as PDF bytes.',
            content: { 'application/pdf': ActivityDiaryPdfBody },
        },
        extraResponses: codedErrorResponses({
            404:
                '`ACTIVITY_NOT_FOUND` when the handle names no lines at all \u2014 a wrong handle. '
                + 'Carries `reference: "treatmentGroupId"`, the same shape the activity '
                + 'correction route answers.\n\n'
                + '`REGISTER_EMPTY_FOR_PERIOD` when lines exist but none is complete \u2014 a '
                + 'two-step treatment still in progress.\n\n'
                + 'Two codes rather than one, because a typo and an unfinished record want '
                + 'different things from the person holding the phone. Neither is a 200 with an '
                + 'empty table: in a document somebody files, an empty table is '
                + 'indistinguishable from a period that was genuinely quiet.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/journal/treatments/{treatmentGroupId}/farm-record/drive',
        operationId: 'exportTreatmentFarmRecordToDrive',
        summary: 'Send one treatment\u2019s \u0414\u041d\u0415\u0412\u041d\u0418\u041a to Google Drive',
        description:
            'The same \u041f\u0440\u0438\u043b\u043e\u0436\u0435\u043d\u0438\u0435 1 document the `GET` of this path returns as bytes, put in the ' +
            'farm\u2019s connected Google Drive instead. Answers JSON saying where it landed, so a ' +
            'client can link straight to the file.\n\n' +
            '**No request body.** The handle is this document\u2019s only input and it is a path ' +
            'segment \u2014 iOS writes the full URL including the query string to the device log, ' +
            'unsuppressably.\n\n' +
            '**Administrators only**, and that is not a separate rule: the export needs the ' +
            'tenant-wide Google credential, and resolving it decrypts and may rotate a stored ' +
            'secret. So a farm worker who recorded the treatment can DOWNLOAD this document and ' +
            'cannot export it \u2014 a real cost, accepted deliberately rather than inventing a ' +
            'permission for \u201cmay send this farm\u2019s documents to an account the admin ' +
            'connected\u201d.\n\n' +
            'Exports accumulate in one folder the app creates, addressed by an id stored on the ' +
            'connection. That id can outlive the folder: `drive.file` only sees files this app ' +
            'created, so a farmer deleting or binning it is invisible until the next export. Both ' +
            'are treated as ordinary states and a new folder is made \u2014 `folderCreated` says ' +
            'so, which is what lets a client explain an apparently empty folder.\n\n' +
            'Behind the `integrations.google` flag and the `JOURNAL` module. Node runtime, 60s ' +
            'budget.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Journal', 'Farm records', 'Integrations'],
        params: TreatmentParams,
        success: {
            status: 200,
            description: 'Exported. The file id, its name in Drive, and Google\u2019s link.',
            schema: FarmRecordDriveExportResultSchema,
        },
        extraResponses: {
            ...codedErrorResponses({
                400: DRIVE_EXPORT_REFUSALS,
                404:
                    '`TREATMENT_NOT_FOUND` when the handle names nothing.\n\n'
                    + '`NOT_IN_BABH_REGISTER` when it names a SOWING (#2316) \u2014 the record exists '
                    + 'and prints in \u00ab\u0414\u041d\u0415\u0412\u041d\u0418\u041a \u041d\u0410 \u0421\u0422\u041e\u041f\u0410\u041d\u0421\u0422\u0412\u041e\u0422\u041e\u00bb, and only this register excludes it. '
                    + 'Decided by the same code the download uses, so the two cannot disagree.',
            }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/journal/{id}',
        operationId: 'getJournalEntry',
        summary: 'Get one journal entry',
        tags: ['Journal'],
        params: EntryParams,
        success: {
            status: 200,
            description:
                'The entry, plus a resolved `fieldOperation` link that is not on the bare model and ' +
                'whether this caller may change the row.',
            schema: LogEntryDetail,
        },
    });

    for (const method of ['put', 'patch'] as const) {
        op(registry, {
            method,
            path: '/api/t/{tenantSlug}/journal/{id}',
            operationId: method === 'put' ? 'replaceJournalEntry' : 'updateJournalEntry',
            summary: method === 'put' ? 'Replace a journal entry' : 'Update a journal entry',
            description:
                'Send `If-Match: <version>` (digits only) AND `Idempotency-Key`. The version ' +
                'increment sits INSIDE the If-Match guard, so an unguarded write changes content ' +
                'without moving `version` and corrupts every later lock — treat If-Match as ' +
                'mandatory. `Idempotency-Key` also drives own-replay detection: a replay carrying ' +
                'the key of the write that already landed returns the existing entry instead of ' +
                'a 409 against your own success. ' +
                'PATCH and PUT are the SAME handler (`export const PATCH = PUT`). ' +
                'A linked id that is not this farm\'s is refused with the codes the create names. ' +
                'A `harvest` payload needs the INVENTORY module (403 `MODULE_DISABLED`), a finished ' +
                'harvest (400 `HARVEST_OUTPUT_NEEDS_DONE`), a product of this farm (404 `PRODUCT_NOT_FOUND`) and, ' +
                'when it names a field, a field of this farm (404 `PARCEL_NOT_FOUND`), and `sourceLotIds` only lots of this farm (400 `SOURCE_LOT_NOT_FOUND`). ' +
                'A row of a recorded treatment or activity is editable by whoever recorded it ' +
                'or a farm admin: anybody else gets 403 `TREATMENT_EDIT_NOT_PERMITTED`.',
            tags: ['Journal'],
            params: EntryParams,
            body: UpdateLogEntrySchema,
            success: { status: 200, description: 'The updated entry.', schema: z.object({ success: z.literal(true), entry: LogEntryLike }) },
            extraResponses: {
                409: {
                    description: '`STALE_DATA` — optimistic-lock conflict: the entry moved on. Resolve it; do not treat it as success. `details` carries `currentVersion` and `expectedVersion`.\n\n`JOURNAL_HARVEST_LOT_EXISTS` — the edit carried `harvest`, and this entry\'s harvest is in stock already (`details.lotId`, `details.lotCode`). Nothing was written; send the edit without it, with `details.currentVersion` as `If-Match`.\n\n`JOURNAL_HARVEST_LOT_STANDS` — the edit changes `type` or `status` so that the entry is no longer a `DONE` `HARVEST`, while its lot is in stock (`details.lotId`, `details.lotCode`). Nothing was written. Withdraw the harvest first with `POST /inventory/lots/{lotId}/withdraw`; the same edit then lands, and the real harvest may be recorded on the entry later. Not asked of a farm with INVENTORY off.',
                    content: { 'application/json': { schema: StaleDataError } },
                },
            },
        });
    }

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/journal/{id}',
        operationId: 'deleteJournalEntry',
        summary: 'Delete a journal entry',
        description:
            'DELETE — the row is erased, and its LogQuantity / LogLocation / '
            + 'LogEquipment / LogEntryFile children cascade with it. Owner ruling '
            + '2026-10-24 removed «Кошче» entirely: there is no trash listing, no '
            + 'restore and no purge, because there is nothing left to restore. The '
            + 'client-side 5-second undo is the only recovery, and it happens BEFORE '
            + 'the request is sent. A row of a recorded treatment or activity is erasable by '
            + 'whoever recorded it or a farm admin: anybody else gets 403 '
            + '`TREATMENT_DELETE_NOT_PERMITTED`.',
        tags: ['Journal'],
        params: EntryParams,
        success: { status: 200, description: 'Deleted.', schema: z.object({ success: z.literal(true) }) },
        extraResponses: codedErrorResponses({
            409: HARVEST_STAYS_409,
        }),
    });

    // ── The entry's files, and its soft-delete lifecycle ──
    //
    // Three routes that complete the ДНЕВНИК surface. The register is a
    // LEGALLY FILED record, which is why delete is soft and purge is a separate,
    // explicit act rather than a harder DELETE on the same path.

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/journal/{id}/files',
        operationId: 'addJournalEntryFile',
        summary: 'Attach a photo or document to an entry',
        description:
            'ONE route, TWO request content types, and which one you send decides what happens:' +
            '\n\n**`multipart/form-data`** uploads the file, mints the FileRecord through the shared storage pipeline and links it — this is the photo-logging path from the field.' +
            '\n\n**`application/json`** attaches an ALREADY-uploaded FileRecord by id (`{ fileRecordId, caption? }`). Upload first, here or via `/evidence/uploads`, then reference the id.' +
            '\n\nRe-attaching a file that is already linked returns the EXISTING link rather than creating a second one, so a retry after a dropped connection does not double-attach a photo.' +
            '\n\n**An uploaded image is re-encoded before it is stored** (#1812). EXIF, XMP and GPS are dropped, which on this route is the point rather than a side effect: a journal attachment is a photo taken at the operation it records, so its GPS tag is by construction the parcel being worked. The format is preserved — a JPEG is stored as a JPEG — and the pixels are unchanged; only the metadata goes. Orientation is baked in first, so a portrait photo from a phone is stored upright rather than relying on a tag that is about to be removed.' +
            '\n\n**Refusal codes.** This route validates the upload itself rather than going through `ingestUploadedFile`, so these are the ones it raises:\n'
            + '- `IMAGE_UNREADABLE` — the magic number said this was an image and the decoder disagreed, so the container is truncated or malformed. A different photo, not the same one re-exported. Raised in place of storing the bytes unstripped, because a file that cannot be decoded is also one no viewer in the product could render.\n'
            + '- `FILE_TYPE_NOT_ALLOWED` — the type is outside the shared allowlist. Checked on the DECLARED type first and again on the sniffed one, so bytes whose real content is inadmissible are refused even when the claim passed.\n'
            + '- `FILE_TOO_LARGE` — over the shared maximum. The limit is on the wire as `maxBytes` rather than only in the sentence, so a translated message can still name the figure.\n'
            + '- `INVALID_FILE` — the `multipart/form-data` body carried no usable file part.\n'
            + '- `PDF_UNREADABLE` — the bytes sniffed as a PDF and could not be parsed, rewritten or re-serialised, so its document metadata (`/Author`, `/Producer`, `/CreationDate` and the XMP packet) could not be removed (#2035). Refused rather than stored unstripped, for the same reason as `IMAGE_UNREADABLE` above: a privacy property that degrades silently to no privacy is not one. Raised on every surface that stores an uploaded PDF — this route, the evidence upload, and the cost-entry invoice through `ingestUploadedFile`.\n'
            + '- `PDF_TOO_COMPLEX` — the PDF needs more memory or time to rewrite than one upload may use. It may be perfectly valid, which is why it is not `PDF_UNREADABLE`: the remedy is to print or export it to a new PDF. Raised on the same surfaces.\n'
            + '- `UPLOAD_INFECTED` — the malware scanner identified something. Nothing is stored. A file the scanner could not check is still stored, and the download route holds it back (`UPLOAD_SCANNER_UNAVAILABLE` is not raised here).',
        tags: ['Journal'],
        params: EntryParams,
        bodyContentType: 'multipart/form-data',
        body: z
            .object({
                file: z.string().openapi({ format: 'binary' }),
                caption: z.string().optional(),
            })
            .openapi('JournalFileUpload', {
                description:
                    'The multipart form. Send `application/json` with `{ fileRecordId, caption? }` instead to attach an already-stored file.',
            }),
        success: {
            status: 201,
            description: 'The link between the entry and the file.',
            schema: z
                .object({
                    id: z.string(),
                    tenantId: z.string(),
                    logEntryId: z.string(),
                    fileRecordId: z.string(),
                    caption: z.string().nullable(),
                    createdAt: z.string().datetime(),
                })
                .passthrough()
                .openapi('JournalFileLink', {
                    description:
                        'The LINK, not the file. An already-linked file returns its existing link, so this is idempotent per (entry, file).',
                }),
        },
        extraResponses: codedErrorResponses({
            411: UPLOAD_LENGTH_REQUIRED_411,
            413: UPLOAD_BODY_LIMIT_413,
            503: UPLOAD_SERVER_BUSY_503,
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/journal/{id}/files',
        operationId: 'removeJournalEntryFile',
        summary: 'Detach a file from an entry',
        description:
            'Takes `fileRecordId` as a QUERY parameter, not a path segment — the link is identified by the pair, and the file may be attached to more than one entry.' +
            '\n\n**The FileRecord SURVIVES.** Detaching unlinks; it does not delete. A photo taken in a field and attached to a legally-filed record is evidence, and removing it from one entry is not a reason to destroy it.',
        tags: ['Journal'],
        params: EntryParams,
        query: z.object({
            fileRecordId: z.string().openapi({ description: 'The file to unlink from this entry.' }),
        }),
        success: {
            status: 200,
            description: 'Detached. The file itself still exists.',
            schema: z.object({ success: z.boolean() }),
        },
    });

}
