/**
 * The assistant PREPARES a draft; the person confirms it — #2578, reshaped by
 * #2632.
 *
 * ## The kind must name a form that EXISTS
 *
 * This file shipped with one kind, `journal-entry`, validated against
 * `CreateLogEntrySchema` — the body of `POST /journal`. The schema was real and
 * the server wrote nothing, which is what I checked. What I never asked is
 * which FORM opens the draft, and the answer was none, on either client:
 *
 *   - `<JournalEntryModal>` is mounted in exactly ONE place,
 *     `journal/[id]/page.tsx`, always with an `initial.id` — it is the EDIT
 *     path and reaches `PUT /journal/{id}`.
 *   - The journal list's «Нов запис» mounts `TreatmentEntryModal`, posting
 *     `/journal/treatments`. Its own comment records the ruling: "«Нов запис»
 *     records a TREATMENT, not a free-form note (#1740). The free-form form is
 *     replaced rather than hidden behind a flag: the owner ruled it replaced".
 *   - The phone dropped its free-form form on 2026-10-10 for the same ruling.
 *
 * So a proposal kind is a claim that a form will open filled, and it is only
 * true of a body some MOUNTED create form posts.
 * `tests/guards/assistant-proposes-but-never-writes.test.ts` holds that
 * (its `KIND_ROUTE`).
 *
 * ## Why the draft canNOT be validated against the whole production schema
 *
 * #2609's rule was "validate the draft against the production schema", and for
 * a treatment that is unsatisfiable BY CONSTRUCTION: `parcelIds` is
 * `.min(1)`, and `doseValue` and `doseUnitId` are required. All three are the
 * person's to supply — parcels on the form's map step, the dose typed, the
 * unit picked from the catalogue.
 *
 * The rule was right about WHY and wrong about WHICH schema can express it. A
 * create body holds two different kinds of field — what a conversation can
 * determine, and what only the person in front of the form can — and checking
 * a draft against the whole thing conflates them.
 *
 * So the draft schema is a `.pick()` of the human-readable fields, made
 * `.partial()`, DERIVED from the production schema. A renamed or retyped field
 * still breaks the draft loudly, which was the point of validating against
 * production; the full schema still validates the POST the person submits,
 * which is where it belongs.
 *
 * ## No ids, ever
 *
 * `.strict()`, so a model reaching for `parcelIds`, `productItemId` or
 * `doseUnitId` is REFUSED rather than silently stripped — a silent strip hands
 * somebody a form missing the thing they asked for, with nothing saying so.
 * Confirmed against the phone (agrent-ios, 2026-11-01): its form is text-first
 * because products are TYPED and the server finds or creates them (owner,
 * 2026-10-09), and the parcels are chosen in step 2.
 */
import { z } from 'zod';

import { CreateFarmTaskSchema, RecordDiaryTreatmentSchema, RecordFarmActivitySchema } from '@/lib/schemas';
import { CostCategorySchema, CreateCostEntrySchema } from '@/app-layer/schemas/grain.schemas';
import { CreateItemSchema } from '@/app-layer/schemas/catalog.schemas';
import { CreateInquirySchema, CreateListingSchema } from '@/app-layer/schemas/exchange.schemas';
import { CreateInsuranceLeadSchema } from '@/app-layer/schemas/insurance.schemas';
import { ReceiveDeliverySchema } from '@/app-layer/schemas/inventory.schemas';
import {
    AddParcelCommentSchema,
    CreateCropSeasonSchema,
    CreateWeedObservationSchema,
} from '@/app-layer/schemas/parcel-history.schemas';
import { CreatePromotionLeadSchema } from '@/app-layer/schemas/promotions.schemas';
import { ChangeDraftSchema } from './change-draft';
import { FARM_TASK_TYPE_KEYS } from '@/lib/agriculture/farm-task-types';
import { INSURANCE_PRODUCT_KEYS, MAX_AREA_DCA, MAX_SUM_INSURED_CENTS } from '@/lib/insurance';
import { CANONICAL_COMMODITIES } from '@/lib/market/commodity-vocabulary';

/**
 * The kinds of thing the assistant may propose. A closed set, and every member
 * must name a body that a MOUNTED create form posts — see the guard.
 *
 * `activity` is PHONE-ONLY today: no web component posts `/journal/activities`.
 * That is a legitimate asymmetry rather than a bug, and it is written down here
 * so the next reader does not take the web gap for one. The web shows such a
 * proposal as text until it grows a form.
 *
 * `field_note` is phone-only as well: the web shows a parcel's comments and has
 * no box to write one in.
 *
 * A kind added here reaches only an app that says it has the form
 * (`openable-proposals.ts`): a phone stays on an old version for weeks.
 */
export const PROPOSAL_KINDS = ['treatment', 'activity', 'cost', 'stock_receipt', 'task', 'field_note', 'weeds', 'crop_season', 'task_close', 'change', 'listing', 'insurance', 'offer_request', 'message'] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

export interface AssistantProposal {
    readonly kind: ProposalKind;
    /** An entity create body, PARTIAL. No id — nothing has been written. */
    readonly draft: Record<string, unknown>;
}

/**
 * One of several prepared forms (#3890). The id tells two forms of one answer
 * apart, and is what the app saves each under, so pressing «Запази» twice on
 * one form is one record while two alike forms stay two.
 */
export interface PreparedProposal extends AssistantProposal {
    readonly id: string;
}

/**
 * The treatment fields a conversation can legitimately determine.
 *
 * Picked from `RecordDiaryTreatmentSchema` so the TYPES come from production:
 * `quarantinePeriodDays` is an integer 0-365 rather than the free text a
 * client might expect, `occurredOn` carries the YYYY-MM-DD regex, and the
 * `kind` enum cannot drift from the route's.
 *
 * Omitted, and each omission is a decision:
 *   - `parcelIds` / `parcels` — the person picks them on the map step.
 *   - `productItemId` / `fertilizerItemId` / `doseUnitId` — ids. A model cannot
 *     know a cuid, and `productName` / `fertilizerName` carry the typed name
 *     the server resolves.
 *   - `doseUnitId` in particular is REQUIRED on the real body and has no
 *     free-text twin, so a draft carries the dose VALUE and not its unit. The
 *     form requires the unit before its own check, so nothing is lost.
 *   - `newProductCategory` — a consequence of what the person picks, not
 *     something to pre-decide for them.
 */
const TREATMENT_DRAFT_FIELDS = [
    'kind',
    'occurredOn',
    'productName',
    'fertilizerName',
    'doseValue',
    'targetNote',
    'phenophase',
    'pppRegistrationNo',
    'quarantinePeriodDays',
    'applicationTechnique',
    // `title` is NOT drafted. Both routes COMPOSE it — the activity schema
    // says "Defaults to the activity name and the block, as the treatments
    // route does", and `TreatmentEntryModal` records the same at its
    // optimistic row: "the server composes the real title". Neither client has
    // a title field, so a drafted one is a field no form consumes — #2632's
    // defect one field down — and a client that DID forward it would override
    // a consistent server-side scheme with a model's prose. Reported by
    // agrent-ios, who asked where to put it; the answer is nowhere.
] as const;

/** The activity fields. `harvestKg` only means anything for a HARVEST. */
const ACTIVITY_DRAFT_FIELDS = ['kind', 'occurredOn', 'harvestKg'] as const;

/**
 * The expense fields a conversation can determine (owner, 2026-11-20: «the
 * assistant should also be able to add expenses»), picked from
 * `CreateCostEntrySchema`, the body `POST /grain/costs` and its batch take.
 *
 * Omitted, each a decision:
 *   - every id — `invoiceFileId`, `plantingId`, `seasonId`, `locationId`,
 *     `parcelId`, `leaseId`, `itemId`, `allocationParcelIds`. A model cannot
 *     know a cuid, and an invoice is a file the person attaches.
 *   - `currency` — the form books in the farm's currency; a model guessing it
 *     is how a 1 000 лв cost becomes 1 000 €.
 *   - `allocationBasis` — a CONSEQUENCE of `commodityCanonical`: a crop means
 *     `CROP`, no crop means the whole farm. The form decides it from that, in
 *     front of the person, rather than taking a second field that could
 *     disagree with the first.
 *   - `amountPerDca` and the payroll pair — input aids of the calculator's
 *     per-decare sheet. A conversation states a TOTAL ("платих 300 лв за
 *     нафта"), which is what `amount` is.
 *
 * `commodityCanonical` goes through the production transform, so «пшеница»
 * arrives as `wheat` and a word that is not a crop is refused for the model
 * to fix, exactly as the route would refuse it.
 */
const COST_DRAFT_FIELDS = ['category', 'amount', 'incurredOn', 'supplier', 'description', 'commodityCanonical'] as const;

/**
 * The delivery fields a conversation can determine (owner, 2026-12-24: «the
 * assistant should be able to add any … quantity in the … warehouse»), from
 * `ReceiveDeliverySchema`, the body `POST /inventory/receipts` takes.
 *
 * Omitted, each a decision:
 *   - `itemId`, `unitId`, `locationId` — ids. The product and the unit travel
 *     as words (`DRAFT_STAND_INS`); the form matches them to what the farm has.
 *   - `newItem` — whether the product is new is the farm's list to answer, and
 *     the assistant does not read it.
 *   - `expiresAt`, `lotCode` — printed on the pack, which the person holds.
 *   - `recordPurchase` — whether the money is also written to «Разходи» is a
 *     choice the form shows; a draft that made it would book money unasked.
 */
const STOCK_DRAFT_FIELDS = ['quantity', 'unitCostAmount', 'totalCostAmount', 'supplier', 'receivedAt'] as const;

/**
 * Lift named fields off a production schema's shape, refusing an unknown one.
 *
 * `.pick()` is what this would obviously be, and it does not work here:
 * `RecordDiaryTreatmentSchema` carries `.superRefine(refineParcelAreaList)`,
 * and zod throws `.pick() cannot be used on object schemas containing
 * refinements`. Worth recording how that was nearly missed — a probe asking
 * `typeof schema.pick === 'function'` answers TRUE, because the method exists;
 * only CALLING it fails. A probe that checks for a method rather than
 * performing the operation has no discriminating power.
 *
 * Reading the shape is better than `.pick()` would have been anyway: a field
 * that no longer exists on the real body throws AT MODULE LOAD naming itself,
 * rather than yielding a draft whose extra key the form silently ignores. That
 * loud failure is the whole reason to derive from production instead of
 * retyping the fields.
 */
function fieldsFrom(
    shape: Record<string, z.ZodTypeAny>,
    keys: readonly string[],
    schemaName: string,
): Record<string, z.ZodTypeAny> {
    const out: Record<string, z.ZodTypeAny> = {};
    for (const key of keys) {
        const field = shape[key];
        if (!field) {
            throw new Error(
                `propose.ts: "${key}" is not a field of ${schemaName}. The production body `
                    + `changed; update the draft field list in the same change rather than `
                    + `dropping the field, which would silently stop prefilling it.`,
            );
        }
        out[key] = field;
    }
    return out;
}

export const ProposeTreatmentArgs = z
    .object(
        fieldsFrom(
            RecordDiaryTreatmentSchema.shape as unknown as Record<string, z.ZodTypeAny>,
            TREATMENT_DRAFT_FIELDS,
            'RecordDiaryTreatmentSchema',
        ),
    )
    .partial()
    .strict();

export const ProposeActivityArgs = z
    .object(
        fieldsFrom(
            RecordFarmActivitySchema.shape as unknown as Record<string, z.ZodTypeAny>,
            ACTIVITY_DRAFT_FIELDS,
            'RecordFarmActivitySchema',
        ),
    )
    .partial()
    .strict()
    // Reading `.shape` lifts the FIELDS and drops the schema's
    // `.superRefine`, which is what lets this draft exist at all — the
    // refinement also enforces `parcelIds`, which the person supplies. But one
    // of its rules is about two DRAFT fields and is re-applied here: the real
    // body refuses `harvestKg` on anything but a HARVEST, so a draft carrying
    // both would open a form the route then rejects. Only checked when both
    // are present, because the draft is partial by design.
    .refine(
        (v) => {
            const d = v as { harvestKg?: number; kind?: string };
            return d.harvestKg === undefined || d.kind === undefined || d.kind === 'HARVEST';
        },
        { message: 'harvestKg belongs to a HARVEST' },
    );

/** An expense draft. Every field optional; `missingCostItems` says what is still needed. */
export const ProposeCostArgs = z
    .object(
        fieldsFrom(
            CreateCostEntrySchema.shape as unknown as Record<string, z.ZodTypeAny>,
            COST_DRAFT_FIELDS,
            'CreateCostEntrySchema',
        ),
    )
    .partial()
    .strict();

/**
 * What the MODEL may send to `propose_cost_entry`: the draft fields, with the
 * crop as the person SAID it (`crop`, «пшеница») rather than the canonical
 * slug the body stores. The tool hands it to `commodityCanonical`, whose
 * production transform resolves it in either language.
 */
export const ProposeCostToolArgs = ProposeCostArgs.omit({ commodityCanonical: true })
    .extend({ crop: z.string().min(1).max(64).optional() })
    .strict();

/**
 * A production field as a draft may carry it: present, or left out. The body
 * also takes `null` for «none», and a draft holding one would tell the form
 * the person said there is no price when they only did not mention it.
 */
function saidField(field: z.ZodTypeAny): z.ZodTypeAny {
    let inner = field;
    while (inner instanceof z.ZodOptional || inner instanceof z.ZodNullable) {
        inner = inner.unwrap() as z.ZodTypeAny;
    }
    return inner;
}

/** A day that exists: `new Date('2026-02-31')` parses, and means 3 March. */
function isCalendarDay(value: unknown): boolean {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const day = new Date(value);
    return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/**
 * The units a stock quantity can be said in: the KEYS of the global unit
 * catalogue (`scripts/import-units.ts`), which is the same on every farm. A
 * bag or a pack is not among them, because the catalogue has no such unit.
 */
export const STOCK_UNIT_KEYS = ['kg', 'g', 't', 'l', 'ml', 'each'] as const;

/** What kind of product it is, from the product form's own enum. */
export const STOCK_CATEGORY_VALUES = CreateItemSchema.shape.category.options;

const STOCK_FIELDS = fieldsFrom(
    ReceiveDeliverySchema.shape as unknown as Record<string, z.ZodTypeAny>,
    STOCK_DRAFT_FIELDS,
    'ReceiveDeliverySchema',
);

/**
 * A delivery draft, and what the MODEL may send: the two are one shape, since
 * nothing here is resolved by the server. The app matches the name and the
 * unit to its own lists, where the person sees the match before saving.
 */
export const ProposeStockReceiptArgs = z
    .object({
        ...Object.fromEntries(Object.entries(STOCK_FIELDS).map(([key, field]) => [key, saidField(field)])),
        // The body takes any parseable date; the form has a day.
        receivedAt: saidField(STOCK_FIELDS.receivedAt).refine(isCalendarDay, 'Use a calendar day, YYYY-MM-DD'),
        /** The product as the person said it, within the product form's bounds. */
        productName: CreateItemSchema.shape.name,
        category: CreateItemSchema.shape.category,
        unitLabel: z.enum(STOCK_UNIT_KEYS),
    })
    .partial()
    .strict()
    // The body's own rule about two DRAFT fields, re-applied for the reason
    // `ProposeActivityArgs` gives.
    .refine(
        (v) => {
            const d = v as { unitCostAmount?: number; totalCostAmount?: number };
            return d.unitCostAmount === undefined || d.totalCostAmount === undefined;
        },
        { message: 'Send unitCostAmount or totalCostAmount, not both' },
    );

/**
 * What a delivery draft still LACKS. Only the product and how much of it: a
 * delivery without a price is a real delivery, and the form asks for the unit
 * when the product is new.
 */
export function missingStockItems(draft: { productName?: unknown; quantity?: unknown }): string[] {
    const missing: string[] = [];
    if (!draft.productName) missing.push('product name');
    if (draft.quantity === undefined) missing.push('quantity, with its unit');
    return missing;
}

/**
 * The daily field work (agri-saas#3891): a task, and the three records that
 * belong to one parcel. Taken from each body as it stands; what is left out
 * is a decision:
 *   - ids (`assigneeUserId`, `locationIds`, `parcelIds`, `equipmentIds`) and
 *     every instant (`dueAt`, `observedAt`, `sownAt`, `harvestedAt`). A name
 *     and a calendar day travel instead (`DRAFT_STAND_INS`).
 *   - a task's `priority`: the task form no longer asks for one (owner,
 *     2026-10-09).
 */
const TASK_DRAFT_FIELDS = ['title', 'description'] as const;
const FIELD_NOTE_DRAFT_FIELDS = ['body'] as const;
const WEEDS_DRAFT_FIELDS = ['weeds', 'notes'] as const;
const CROP_SEASON_DRAFT_FIELDS = ['year', 'cropType', 'yieldKgPerDca', 'notes'] as const;

/** A body's fields as a draft holds them: sent when said, never null. */
function saidFieldsFrom(
    schema: { readonly shape: unknown },
    keys: readonly string[],
    schemaName: string,
): Record<string, z.ZodTypeAny> {
    const fields = fieldsFrom(schema.shape as Record<string, z.ZodTypeAny>, keys, schemaName);
    return Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, saidField(field)]));
}

export const CalendarDay = z.string().refine(isCalendarDay, 'Use a calendar day, YYYY-MM-DD');

/** The one parcel a field record is about, as the server resolved it. */
const ChosenParcel = z.object({ id: z.string().min(1), label: z.string().min(1) }).strict();

/** The person's own words for one parcel. */
const ONE_PARCEL_WORDS = {
    /** A block's name, «Север». */
    blockName: z.string().min(1).max(120).optional(),
    /** A parcel's name or cadastral number. */
    parcelNumber: z.string().min(1).max(64).optional(),
};

const TASK_SAID = {
    ...saidFieldsFrom(CreateFarmTaskSchema, TASK_DRAFT_FIELDS, 'CreateFarmTaskSchema'),
    /** From the catalogue the route checks against, so an unknown key fails here. */
    farmTaskType: z.enum(FARM_TASK_TYPE_KEYS as [string, ...string[]]),
    dueOn: CalendarDay,
};

/** What the MODEL may send to `propose_task`: words for the field and the person. */
export const ProposeTaskToolArgs = z
    .object({
        ...TASK_SAID,
        blockName: z.string().min(1).max(120),
        parcelNumbers: z.array(z.string().min(1).max(64)).min(1).max(50),
        crop: z.string().min(1).max(60),
        /** Whoever is to do it, as said. */
        assigneeName: z.string().min(1).max(120),
        /** The person writing is to do it themselves. */
        forMe: z.boolean(),
    })
    .partial()
    .strict();

/**
 * A task DRAFT. `assignee.said` is the person's own word for the colleague:
 * the member's stored name stays on the server, because the consent text does
 * not name colleagues. The form shows the name from its own list, by the id.
 */
export const TaskDraftSchema = z
    .object({
        ...TASK_SAID,
        chosenParcels: z.array(ChosenParcel).min(1).max(100),
        assignee: z.object({ id: z.string().min(1), said: z.string().min(1).nullable() }).strict(),
    })
    .partial()
    .strict();

/** The longest note `addParcelComment` keeps, and the longest crop name. */
const NOTE_LIMIT = 2000;
const CROP_LIMIT = 80;

const FIELD_NOTE_SAID = {
    ...saidFieldsFrom(AddParcelCommentSchema, FIELD_NOTE_DRAFT_FIELDS, 'AddParcelCommentSchema'),
    body: z.string().min(1).max(NOTE_LIMIT),
};
export const ProposeFieldNoteToolArgs = z.object({ ...FIELD_NOTE_SAID, ...ONE_PARCEL_WORDS }).partial().strict();
export const FieldNoteDraftSchema = z.object({ ...FIELD_NOTE_SAID, chosenParcel: ChosenParcel }).partial().strict();

const WEEDS_SAID = {
    ...saidFieldsFrom(CreateWeedObservationSchema, WEEDS_DRAFT_FIELDS, 'CreateWeedObservationSchema'),
    weeds: z.array(z.string().min(1).max(120)).min(1).max(50),
    notes: z.string().min(1).max(NOTE_LIMIT),
    observedOn: CalendarDay,
};
export const ProposeWeedsToolArgs = z.object({ ...WEEDS_SAID, ...ONE_PARCEL_WORDS }).partial().strict();
export const WeedsDraftSchema = z.object({ ...WEEDS_SAID, chosenParcel: ChosenParcel }).partial().strict();

const CROP_SEASON_SAID = {
    ...saidFieldsFrom(CreateCropSeasonSchema, CROP_SEASON_DRAFT_FIELDS, 'CreateCropSeasonSchema'),
    cropType: z.string().min(1).max(CROP_LIMIT),
    notes: z.string().min(1).max(NOTE_LIMIT),
    sownOn: CalendarDay,
    harvestedOn: CalendarDay,
};
export const ProposeCropSeasonToolArgs = z.object({ ...CROP_SEASON_SAID, ...ONE_PARCEL_WORDS }).partial().strict();
export const CropSeasonDraftSchema = z
    .object({ ...CROP_SEASON_SAID, chosenParcel: ChosenParcel })
    .partial()
    .strict();

/**
 * Closing a task: the form's three questions (owner, 2026-10-08), filled only
 * with what was said. The form writes them into the body's `resolution` and
 * sets the status itself, so neither is here: a draft cannot cancel a task.
 */
const TASK_CLOSE_SAID = {
    completed: z.boolean(),
    weeds: z.array(z.string().min(1).max(120)).min(1).max(50),
    noWeeds: z.literal(true),
    comment: z.string().min(1).max(NOTE_LIMIT),
};
export const ProposeTaskCloseToolArgs = z
    .object({ ...TASK_CLOSE_SAID, taskName: z.string().min(1).max(200), onScreen: z.literal(true) })
    .partial()
    .strict();
export const TaskCloseDraftSchema = z
    .object({
        ...TASK_CLOSE_SAID,
        chosenTask: z.object({ id: z.string().min(1), title: z.string().min(1) }).strict(),
    })
    .partial()
    .strict();

/**
 * A listing for «Борса». The contact, the name shown on it and whether it
 * carries the farm's name are left out: they decide what strangers learn about
 * the farm, so only the person sets them, on the form.
 */
const LISTING_DRAFT_FIELDS = ['side', 'kind', 'commodity', 'quantityTonnes', 'pricePerTonne', 'regionCode', 'description'] as const;
const LISTING_SAID = {
    ...saidFieldsFrom(CreateListingSchema, LISTING_DRAFT_FIELDS, 'CreateListingSchema'),
    // The body's own fields turn what they read into the stored value; a draft
    // holds that value already.
    quantityTonnes: z.number().finite().positive().max(1_000_000),
    pricePerTonne: z.number().finite().min(0).max(10_000_000),
    description: z.string().min(1).max(NOTE_LIMIT),
    /** The last day it is shown. The form turns it into the body's instant. */
    expiresOn: CalendarDay,
};
export const ProposeListingToolArgs = z
    .object({
        ...LISTING_SAID,
        /** The crop and the oblast as said; the server finds the stored value. */
        commodity: z.string().min(1).max(60),
        regionCode: z.never(),
        region: z.string().min(1).max(60),
    })
    .partial()
    .strict();
export const ListingDraftSchema = z
    .object({ ...LISTING_SAID, commodity: z.enum(CANONICAL_COMMODITIES) })
    .partial()
    .strict();

/**
 * A request for an insurance offer on one parcel. The price is never here: the
 * form shows it from the catalogue. The sum is in euro, as it is said; the
 * form writes the body's cents.
 */
const INSURANCE_SAID = {
    ...saidFieldsFrom(CreateInsuranceLeadSchema, ['message'], 'CreateInsuranceLeadSchema'),
    message: z.string().min(1).max(NOTE_LIMIT),
    productKey: z.enum(INSURANCE_PRODUCT_KEYS),
    areaDca: z.number().finite().positive().max(MAX_AREA_DCA),
    sumInsured: z.number().finite().positive().max(MAX_SUM_INSURED_CENTS / 100),
    instalments: z.number().int().min(1).max(4),
};
export const ProposeInsuranceToolArgs = z.object({ ...INSURANCE_SAID, ...ONE_PARCEL_WORDS }).partial().strict();
export const InsuranceDraftSchema = z.object({ ...INSURANCE_SAID, chosenParcel: ChosenParcel }).partial().strict();

/**
 * A record found by the person's own words, and those words. What it is called
 * is somebody else's text (an advertiser's title, another person's name), so
 * the model gets only the words back and the form shows the rest by the id.
 */
const FoundBySaying = z.object({ id: z.string().min(1), said: z.string().min(1).max(200) }).strict();

/**
 * A question to the company behind an offer in «Оферти». The consent to share
 * the farm's contact is not here, nor could be: the person ticks it.
 */
const OFFER_REQUEST_SAID = {
    ...saidFieldsFrom(CreatePromotionLeadSchema, ['message'], 'CreatePromotionLeadSchema'),
    message: z.string().min(1).max(NOTE_LIMIT),
};
export const ProposeOfferRequestToolArgs = z
    .object({ ...OFFER_REQUEST_SAID, offerName: z.string().min(1).max(200) })
    .partial()
    .strict();
export const OfferRequestDraftSchema = z
    .object({ ...OFFER_REQUEST_SAID, chosenOffer: FoundBySaying })
    .partial()
    .strict();

/**
 * Where a message can go. Each has a composer of its own in the app, so each
 * is named on its own in the header, like the subjects of a correction.
 */
export const MESSAGE_TARGETS = ['listing', 'thread', 'conversation', 'channel'] as const;
export type MessageTarget = (typeof MESSAGE_TARGETS)[number];

/** The text of an inquiry: the shortest of the four composers, so none has to cut a draft. */
const MessageText = CreateInquirySchema.shape.message;
export const ProposeMessageToolArgs = z
    .object({
        target: z.enum(MESSAGE_TARGETS),
        text: MessageText,
        /** The person, the farm or the channel, as said. */
        recipient: z.string().min(1).max(200),
        /** What a listing is told apart by, as said. */
        crop: z.string().min(1).max(60),
        region: z.string().min(1).max(60),
    })
    .partial()
    .strict();
export const MessageDraftSchema = z
    .object({ target: z.enum(MESSAGE_TARGETS), text: MessageText, recipient: FoundBySaying })
    .strict();

/**
 * What a listing still LACKS. Without a region the form asks for it, and
 * without a price it reads «по договаряне», so neither is asked for here.
 */
export function missingListingItems(draft: { side?: unknown; commodity?: unknown; quantityTonnes?: unknown }): string[] {
    const missing: string[] = [];
    if (!draft.side) missing.push('whether it is for sale or wanted');
    if (!draft.commodity) missing.push('crop');
    if (draft.quantityTonnes === undefined) missing.push('quantity in tonnes');
    return missing;
}

/** What a request for an insurance offer still LACKS: the rest is on the form. */
export function missingInsuranceItems(draft: { chosenParcel?: unknown; message?: unknown; productKey?: unknown }): string[] {
    const missing: string[] = [];
    if (!draft.chosenParcel) missing.push('one parcel (its name or cadastral number)');
    if (!draft.message && !draft.productKey) missing.push('what to insure against, or a question to the insurer');
    return missing;
}

/** What a task draft still LACKS. Field, day and person are the form's to leave empty. */
export function missingTaskItems(draft: { title?: unknown; farmTaskType?: unknown }): string[] {
    const missing: string[] = [];
    if (!draft.title) missing.push('title (what is to be done)');
    if (!draft.farmTaskType) missing.push('type of work');
    return missing;
}

/** What a parcel's record still LACKS. The day defaults to today in the form. */
export function missingParcelRecordItems(
    kind: 'field_note' | 'weeds' | 'crop_season',
    draft: { chosenParcel?: unknown; body?: unknown; weeds?: unknown; year?: unknown; cropType?: unknown },
): string[] {
    const missing: string[] = [];
    if (!draft.chosenParcel) missing.push('one parcel (its name or cadastral number)');
    if (kind === 'field_note' && !draft.body) missing.push('text of the note');
    if (kind === 'weeds' && !draft.weeds) missing.push('weeds seen');
    if (kind === 'crop_season' && !draft.cropType) missing.push('crop');
    if (kind === 'crop_season' && draft.year === undefined) missing.push('harvest year');
    return missing;
}

/** The categories a cost may carry, from the production enum — never retyped. */
export const COST_CATEGORY_VALUES = CostCategorySchema.options;

/**
 * What an expense draft still LACKS — the treatment rule (#3162) applied to a
 * cost: while anything is listed, the tool proposes nothing and the model
 * asks. Only what the route needs and a conversation can give: what it was
 * for and how much. The day defaults to today in the form, so it is not asked.
 */
export function missingCostItems(draft: { category?: unknown; amount?: unknown }): string[] {
    const missing: string[] = [];
    if (!draft.category) missing.push('category (what the expense was for)');
    if (draft.amount === undefined) missing.push('amount');
    return missing;
}

/**
 * What the MODEL may send to `propose_treatment` — agri-saas#3162.
 *
 * The draft fields above plus the farmer's own WORDS for the field and the
 * dose unit (owner ruling 2026-11-17: the assistant asks until the record is
 * complete, field included). Words, never ids: the server resolves them
 * (`place.ts`), so `.strict()` still refuses a `parcelIds` or a `doseUnitId`
 * from the model.
 */
export const ProposeTreatmentToolArgs = ProposeTreatmentArgs.extend({
    /** A block's name, «Север». */
    blockName: z.string().min(1).max(120).optional(),
    /** Parcel names or cadastral numbers. */
    parcelNumbers: z.array(z.string().min(1).max(64)).min(1).max(50).optional(),
    /** A crop, «пшеница»: every parcel growing it. */
    crop: z.string().min(1).max(60).optional(),
    /** The dose unit as said, «л/дка». The form matches it to its catalogue. */
    doseUnit: z.string().min(1).max(20).optional(),
}).strict();

/**
 * The draft keys that are NOT production fields, and the production field
 * each one stands in for (#3162). The form turns each into its production
 * field: the resolved parcels into `parcelIds`, the unit's label into the
 * catalogue's `doseUnitId`. Declared so the registry test can hold the
 * coupling — a stand-in for a field the real body no longer has fails there.
 */
export const DRAFT_STAND_INS: Readonly<Record<string, string>> = {
    chosenParcels: 'parcelIds',
    doseUnitLabel: 'doseUnitId',
    // A delivery (2026-12-24): the name and its category become an existing
    // product or a new one, the unit's key the catalogue's id.
    productName: 'itemId',
    category: 'newItem',
    unitLabel: 'unitId',
    // Field work (#3891): a calendar day becomes the body's instant, in the
    // farm's own time zone; the member's id is the body's assignee.
    dueOn: 'dueAt',
    assignee: 'assigneeUserId',
    observedOn: 'observedAt',
    sownOn: 'sownAt',
    harvestedOn: 'harvestedAt',
    // Closing a task: the three answers become the closing note.
    completed: 'resolution',
    weeds: 'resolution',
    noWeeds: 'resolution',
    comment: 'resolution',
    // The market (#3891): the last day becomes an instant, the insured
    // product, area and sum the body's quote.
    expiresOn: 'expiresAt',
    productKey: 'quote',
    areaDca: 'quote',
    sumInsured: 'quote',
    instalments: 'quote',
    chosenOffer: 'promotionId',
};

/**
 * Draft keys the form puts into the route's PATH: a parcel's records are
 * posted under the parcel and a task's status under the task, so neither id is
 * on a body. The registry test holds
 * each one to a `[segment]` of the kind's own route.
 */
export const DRAFT_PATH_STAND_INS: Readonly<Record<string, string>> = {
    chosenParcel: 'parcelId',
    chosenTask: 'taskId',
};

/**
 * A treatment DRAFT as it rides the answer — the model's fields plus what the
 * SERVER resolved. `chosenParcels`, not `parcels`: the production body has a
 * `parcels` of another shape, and a draft key that collides with a body key
 * is a form prefilling the wrong thing.
 */
export const TreatmentDraftSchema = ProposeTreatmentArgs.extend({
    chosenParcels: z
        .array(z.object({ id: z.string().min(1), label: z.string().min(1), crop: z.string().min(1) }).strict())
        .min(1)
        .optional(),
    doseUnitLabel: z.string().min(1).max(20).optional(),
}).strict();

/** Kind → its draft schema. The registry the guard and `runTool` both read. */
export const PROPOSAL_SCHEMAS: Readonly<Record<ProposalKind, z.ZodType<unknown>>> = {
    treatment: TreatmentDraftSchema,
    activity: ProposeActivityArgs,
    cost: ProposeCostArgs,
    stock_receipt: ProposeStockReceiptArgs,
    task: TaskDraftSchema,
    field_note: FieldNoteDraftSchema,
    weeds: WeedsDraftSchema,
    crop_season: CropSeasonDraftSchema,
    task_close: TaskCloseDraftSchema,
    change: ChangeDraftSchema,
    listing: ListingDraftSchema,
    insurance: InsuranceDraftSchema,
    offer_request: OfferRequestDraftSchema,
    message: MessageDraftSchema,
};

/**
 * What a treatment draft still LACKS to be a complete ДНЕВНИК record —
 * agri-saas#3162. While anything is listed, the tool proposes nothing and the
 * model asks. The list is the register's: the field, the input, the dose with
 * its unit, the day, and for a spray what it was against.
 */
/**
 * The fields `missingTreatmentItems` reads, typed by hand: the draft schema's
 * shape is lifted from production through an index signature, so zod infers
 * its keys as `unknown` and the checks below would not typecheck against it.
 */
export interface TreatmentDraftView {
    readonly kind?: unknown;
    readonly occurredOn?: unknown;
    readonly productName?: unknown;
    readonly fertilizerName?: unknown;
    readonly doseValue?: unknown;
    readonly targetNote?: unknown;
    readonly doseUnitLabel?: string;
    readonly chosenParcels?: readonly unknown[];
}

export function missingTreatmentItems(draft: TreatmentDraftView): string[] {
    const missing: string[] = [];
    if (!draft.kind) missing.push('kind (spray, fertilise or sow)');
    if (!draft.chosenParcels?.length) missing.push('field (a block name, a parcel or cadastral number, or a crop)');
    if (draft.kind === 'FERTILIZE' ? !draft.fertilizerName : !draft.productName) {
        missing.push(draft.kind === 'FERTILIZE' ? 'fertiliser name' : draft.kind === 'SEED' ? 'seed variety' : 'product name');
    }
    if (draft.doseValue === undefined) missing.push('dose');
    if (!draft.doseUnitLabel) missing.push('dose unit (e.g. л/дка, кг/дка)');
    if (!draft.occurredOn) missing.push('date');
    if (draft.kind === 'SPRAY' && !draft.targetNote) missing.push('target (the pest, disease or weed)');
    return missing;
}

/**
 * The `kind` values each proposal admits, DERIVED from the production enum so
 * a JSON-Schema handed to the model cannot offer a value the route refuses.
 * Hand-writing these is how three of five work-item statuses came out wrong.
 */
export const TREATMENT_KIND_VALUES = RecordDiaryTreatmentSchema.shape.kind.options;
export const ACTIVITY_KIND_VALUES = RecordFarmActivitySchema.shape.kind.options;

export interface ProposalOutcome {
    readonly ok: boolean;
    /** Present only when the draft validated. */
    readonly proposal: AssistantProposal | null;
    /** For the MODEL to read — why its draft was refused, so it can retry. */
    readonly message: string;
}

/**
 * Validate a proposed draft. Writes nothing.
 *
 * Returns `ok: false` with a reason rather than throwing, for `runTool`'s
 * reason: the model can act on a refusal and cannot act on a dead stream.
 *
 * An EMPTY draft is refused. Every field is optional so the model may send
 * what it knows, but a proposal carrying nothing would open a blank form and
 * claim the assistant had prepared something.
 */
export function proposeDraft(kind: ProposalKind, args: unknown): ProposalOutcome {
    const schema = PROPOSAL_SCHEMAS[kind];
    const parsed = schema.safeParse(args);
    if (!parsed.success) {
        return {
            ok: false,
            proposal: null,
            message: `Draft rejected: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        };
    }
    const draft = parsed.data as Record<string, unknown>;
    if (Object.keys(draft).length === 0) {
        return {
            ok: false,
            proposal: null,
            message: 'Draft rejected: it is empty. Say at least what and when.',
        };
    }
    return {
        ok: true,
        proposal: { kind, draft },
        message: 'Draft prepared. The person confirms it; nothing has been saved.',
    };
}
