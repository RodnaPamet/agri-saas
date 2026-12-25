/**
 * The drafts of the web forms the assistant fills in (#3891): what a machine, a
 * contract or a crop plan may carry, and what the person can say for it.
 *
 * One `page_form` kind covers them all. Each form's fields come from the body
 * that very form sends, so a field that disappears there breaks here at load.
 * Which page and which fields the browser knows is in
 * `@/lib/assistant/page-forms`.
 *
 * What is left out on purpose: the owner and the keeper of a machine (people),
 * a contract's status and its own notes on the price (a decision, and a private
 * note), a season's status, and everything the planning form works out from the
 * chosen variety.
 *
 * @module app-layer/ai/assistant/page-form-draft
 */
import { z } from 'zod';

import {
    CreateBinSchema,
    CreateContractSchema,
    CreateGrainDeliverySchema,
    CreateYieldRecordSchema,
} from '@/app-layer/schemas/grain.schemas';
import {
    CreateCropPlanSchema,
    CreateCropVarietySchema,
    CreateSeasonSchema,
} from '@/app-layer/schemas/planning.schemas';
import {
    BIN_KINDS,
    CONTRACT_TYPES,
    MACHINE_TYPES,
    PAGE_FORM,
    type PageFormName,
    SERVICE_KINDS,
    SOWING_METHODS,
} from '@/lib/assistant/page-forms';
import { CreateAssetMaintenanceSchema, CreateAssetSchema } from '@/lib/schemas';

import { CalendarDay, ChosenParcel, saidFieldsFrom } from './draft-fields';

/** A saved record under the name it is told apart by. The same shape for all. */
const Chosen = ChosenParcel;

/** A name or a number typed by hand. The body has no limit of its own for these. */
const ShortWords = z.string().min(1).max(200);

/** 10 dca are one hectare, and the yield form keeps hectares. */
export const DCA_PER_HA = 10;

const MACHINE = {
    ...saidFieldsFrom(
        CreateAssetSchema,
        ['name', 'type', 'manufacturer', 'model', 'serialNumber', 'year', 'purchaseDate', 'purchaseCost'],
        'CreateAssetSchema',
    ),
    name: ShortWords,
    manufacturer: ShortWords,
    model: ShortWords,
    serialNumber: ShortWords,
    purchaseDate: CalendarDay,
};
const SERVICE = {
    ...saidFieldsFrom(
        CreateAssetMaintenanceSchema,
        ['kind', 'description', 'cost', 'meterAtService', 'nextDueMeter'],
        'CreateAssetMaintenanceSchema',
    ),
    // Moments in the body, days in what a person says.
    doneOn: CalendarDay,
    nextDueOn: CalendarDay,
    chosenMachine: Chosen,
};
const CONTRACT = {
    ...saidFieldsFrom(
        CreateContractSchema,
        [
            'counterparty',
            'type',
            'commodity',
            'volumeTonnes',
            'pricePerTonne',
            'deliveryStart',
            'deliveryEnd',
            'key',
            'terms',
        ],
        'CreateContractSchema',
    ),
    commodity: z.string().min(1).max(120),
    key: z.string().min(1).max(120),
    terms: z.string().min(1).max(2000),
    deliveryStart: CalendarDay,
    deliveryEnd: CalendarDay,
};
const DELIVERY = {
    ...saidFieldsFrom(
        CreateGrainDeliverySchema,
        ['deliveredAt', 'tonnes', 'reference'],
        'CreateGrainDeliverySchema',
    ),
    reference: z.string().min(1).max(120),
    deliveredAt: CalendarDay,
    chosenContract: Chosen,
};
const BIN = saidFieldsFrom(CreateBinSchema, ['name', 'kind', 'capacityTonnes'], 'CreateBinSchema');
const YIELD = {
    ...saidFieldsFrom(
        CreateYieldRecordSchema,
        ['commodity', 'harvestedAt', 'grossTonnes', 'moisturePct'],
        'CreateYieldRecordSchema',
    ),
    commodity: z.string().min(1).max(120),
    harvestedAt: CalendarDay,
    areaDca: z.number().finite().positive().max(1_000_000),
    chosenBlock: Chosen,
};
const SEASON = {
    ...saidFieldsFrom(CreateSeasonSchema, ['name', 'startDate', 'endDate'], 'CreateSeasonSchema'),
    startDate: CalendarDay,
    endDate: CalendarDay,
};
const CROP_PLAN = {
    ...saidFieldsFrom(
        CreateCropPlanSchema,
        ['name', 'method', 'firstSowDate', 'successions', 'intervalDays', 'notes'],
        'CreateCropPlanSchema',
    ),
    firstSowDate: CalendarDay,
    chosenCrop: Chosen,
    chosenSeason: Chosen,
    chosenBlock: Chosen,
    chosenParcel: Chosen,
};
const VARIETY = {
    ...saidFieldsFrom(CreateCropVarietySchema, ['name', 'daysToMaturity'], 'CreateCropVarietySchema'),
    chosenCrop: Chosen,
};

/** Where in the farm the form is, for an app that opens the web page itself. */
const Page = z.string().regex(/^\/(?!\/)[\w\-/]*$/);

function draftOf<F extends PageFormName>(form: F, fields: Record<string, z.ZodTypeAny>) {
    const saved = PAGE_FORM[form].edit === undefined ? {} : { record: Chosen };
    return z.object({ ...fields, ...saved, web: Page }).partial().extend({ form: z.literal(form) }).strict();
}

/** Form → its draft. `tests/unit/ai/assistant-page-forms.test.ts` holds each to its body. */
export const PAGE_FORM_DRAFTS = {
    machine: draftOf('machine', MACHINE),
    service: draftOf('service', SERVICE),
    contract: draftOf('contract', CONTRACT),
    delivery: draftOf('delivery', DELIVERY),
    bin: draftOf('bin', BIN),
    yield: draftOf('yield', YIELD),
    season: draftOf('season', SEASON),
    crop_plan: draftOf('crop_plan', CROP_PLAN),
    variety: draftOf('variety', VARIETY),
} as const;

export const PageFormDraftSchema = z.discriminatedUnion('form', [
    PAGE_FORM_DRAFTS.machine,
    PAGE_FORM_DRAFTS.service,
    PAGE_FORM_DRAFTS.contract,
    PAGE_FORM_DRAFTS.delivery,
    PAGE_FORM_DRAFTS.bin,
    PAGE_FORM_DRAFTS.yield,
    PAGE_FORM_DRAFTS.season,
    PAGE_FORM_DRAFTS.crop_plan,
    PAGE_FORM_DRAFTS.variety,
]);

// ── What the model may say, one tool per part of the farm ──────────

/** The person's own words for something saved: a name, or part of one. */
const Words = z.string().min(1).max(200);
const Tonnes = z.number().finite().positive().max(1_000_000);

export const MACHINE_FORMS = ['machine', 'service'] as const satisfies readonly PageFormName[];
export const GRAIN_FORMS = ['contract', 'delivery', 'bin', 'yield'] as const satisfies readonly PageFormName[];
export const PLANNING_FORMS = ['season', 'crop_plan', 'variety'] as const satisfies readonly PageFormName[];

export const MachineFormToolArgs = z
    .object({
        correct: Words,
        machine: Words,
        name: Words,
        type: z.enum(MACHINE_TYPES),
        manufacturer: Words,
        model: Words,
        serialNumber: Words,
        year: z.number().int(),
        purchaseDate: CalendarDay,
        cost: z.number().finite().min(0),
        work: z.enum(SERVICE_KINDS),
        doneOn: CalendarDay,
        description: z.string().min(1).max(2000),
        meter: z.number().finite().min(0),
        nextDueOn: CalendarDay,
        nextDueMeter: z.number().finite().min(0),
    })
    .partial()
    .extend({ form: z.enum(MACHINE_FORMS) })
    .strict();

export const GrainFormToolArgs = z
    .object({
        correct: Words,
        contract: Words,
        counterparty: Words,
        contractType: z.enum(CONTRACT_TYPES),
        contractNumber: z.string().min(1).max(120),
        crop: z.string().min(1).max(120),
        tonnes: Tonnes,
        pricePerTonne: z.number().finite().min(0),
        deliveryStart: CalendarDay,
        deliveryEnd: CalendarDay,
        terms: z.string().min(1).max(2000),
        day: CalendarDay,
        reference: z.string().min(1).max(120),
        name: Words,
        storeKind: z.enum(BIN_KINDS),
        blockName: Words,
        moisturePct: z.number().finite().min(0),
        areaDca: z.number().finite().positive(),
    })
    .partial()
    .extend({ form: z.enum(GRAIN_FORMS) })
    .strict();

export const PlanningFormToolArgs = z
    .object({
        correct: Words,
        name: Words,
        crop: Words,
        season: Words,
        blockName: Words,
        parcelNumber: Words,
        startDate: CalendarDay,
        endDate: CalendarDay,
        method: z.enum(SOWING_METHODS),
        firstSowDate: CalendarDay,
        successions: z.number().int(),
        intervalDays: z.number().int(),
        daysToMaturity: z.number().int(),
        notes: z.string().min(1).max(2000),
    })
    .partial()
    .extend({ form: z.enum(PLANNING_FORMS) })
    .strict();

/**
 * Which of a tool's values goes into which field of which form. A value that is
 * looked up first (a machine, a crop, a block) is not here: `farm-drafts.ts`
 * finds it. A value with no place on the form is refused, not dropped, so the
 * person never hears that something was filled in when it was not.
 */
export const VALUE_FIELDS: Readonly<Record<PageFormName, Readonly<Record<string, string>>>> = {
    machine: {
        name: 'name',
        type: 'type',
        manufacturer: 'manufacturer',
        model: 'model',
        serialNumber: 'serialNumber',
        year: 'year',
        purchaseDate: 'purchaseDate',
        cost: 'purchaseCost',
    },
    service: {
        work: 'kind',
        doneOn: 'doneOn',
        description: 'description',
        cost: 'cost',
        meter: 'meterAtService',
        nextDueOn: 'nextDueOn',
        nextDueMeter: 'nextDueMeter',
    },
    contract: {
        counterparty: 'counterparty',
        contractType: 'type',
        contractNumber: 'key',
        crop: 'commodity',
        tonnes: 'volumeTonnes',
        pricePerTonne: 'pricePerTonne',
        deliveryStart: 'deliveryStart',
        deliveryEnd: 'deliveryEnd',
        terms: 'terms',
    },
    delivery: { day: 'deliveredAt', tonnes: 'tonnes', reference: 'reference' },
    bin: { name: 'name', storeKind: 'kind', tonnes: 'capacityTonnes' },
    yield: {
        crop: 'commodity',
        day: 'harvestedAt',
        tonnes: 'grossTonnes',
        moisturePct: 'moisturePct',
        areaDca: 'areaDca',
    },
    season: { name: 'name', startDate: 'startDate', endDate: 'endDate' },
    crop_plan: {
        name: 'name',
        method: 'method',
        firstSowDate: 'firstSowDate',
        successions: 'successions',
        intervalDays: 'intervalDays',
        notes: 'notes',
    },
    variety: { name: 'name', daysToMaturity: 'daysToMaturity' },
};

/** What is looked up before it goes into the form: the tool's words → the field. */
export const RECORD_FIELDS: Readonly<Record<PageFormName, Readonly<Record<string, string>>>> = {
    machine: {},
    service: { machine: 'chosenMachine' },
    contract: {},
    delivery: { contract: 'chosenContract' },
    bin: {},
    yield: { blockName: 'chosenBlock' },
    season: {},
    crop_plan: {
        crop: 'chosenCrop',
        season: 'chosenSeason',
        blockName: 'chosenBlock',
        parcelNumber: 'chosenParcel',
    },
    variety: { crop: 'chosenCrop' },
};

/**
 * What a form for a NEW record still lacks to be worth opening. Only what says
 * which thing it is about: the form itself asks for the rest.
 */
const NEEDED: Readonly<Record<PageFormName, Readonly<Record<string, string>>>> = {
    machine: { name: 'what the machine is called' },
    service: { chosenMachine: 'which machine' },
    contract: { counterparty: 'who the contract is with' },
    delivery: { chosenContract: 'which contract', tonnes: 'how many tonnes' },
    bin: { name: 'what the bin or the store is called' },
    yield: { commodity: 'crop', grossTonnes: 'how many tonnes' },
    season: { name: 'what the season is called' },
    crop_plan: { chosenCrop: 'crop' },
    variety: { chosenCrop: 'crop', name: 'name of the variety' },
};

export function missingPageFormItems(form: PageFormName, draft: Readonly<Record<string, unknown>>): string[] {
    if (draft.record !== undefined) return [];
    return Object.entries(NEEDED[form]).flatMap(([field, words]) => (draft[field] === undefined ? [words] : []));
}

/** Held by a test: every form belongs to exactly one tool. */
export const TOOL_FORMS = [MACHINE_FORMS, GRAIN_FORMS, PLANNING_FORMS] as const;
