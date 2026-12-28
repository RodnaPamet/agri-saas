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
 * chosen variety. Of the rent forms: who owns what share and who inherits
 * whom. Of the farm's details: the ЕИК and the УРН, which staff verify the farm
 * by and which are sent for checking on their own.
 * Of an invitation: the owner's role. Of a document: its owner and its file. Of
 * the notice to the beekeepers: the parcels, which the person marks on the form.
 * Of the public page: its address, the consent and whether it is published.
 * Of a promotion: the permit number of a plant protection product, which the
 * person who publishes it reads for themselves, its picture and its leaflet. Of
 * the prices of a day: their units. A national number (ЕГН) is nowhere, because
 * the forms have none.
 *
 * @module app-layer/ai/assistant/page-form-draft
 */
import { z } from 'zod';

import { CreateAgriEventSchema } from '@/app-layer/schemas/agri-event.schemas';
import { CreateItemSchema } from '@/app-layer/schemas/catalog.schemas';
import { UpdateFarmBrandSchema } from '@/app-layer/schemas/farm-brand.schemas';
import { UpdateFarmProfileSchema } from '@/app-layer/schemas/farm-profile.schemas';
import {
    CreateBinSchema,
    SetExpectedYieldSchema,
    CreateContractSchema,
    CreateGrainDeliverySchema,
    CreateYieldRecordSchema,
} from '@/app-layer/schemas/grain.schemas';
import { LandOwnerSchema } from '@/app-layer/schemas/land-owner.schemas';
import { LandPropertySchema } from '@/app-layer/schemas/land-property.schemas';
import { LeasePaymentSchema, ParcelLeaseSchema } from '@/app-layer/schemas/lease.schemas';
import {
    CreateCropPlanSchema,
    CreateCropVarietySchema,
    CreateSeasonSchema,
} from '@/app-layer/schemas/planning.schemas';
import { CreatePromotionSchema, UpdateCompanySchema } from '@/app-layer/schemas/promotion-admin.schemas';
import {
    BIN_KINDS,
    CONTRACT_TYPES,
    ENTRY_STATUSES,
    EVENT_KINDS,
    LEASE_KINDS,
    MACHINE_TYPES,
    MEMBER_ROLES,
    OBLASTS,
    PAGE_FORM,
    type PageFormName,
    PRODUCT_CATEGORIES,
    PROMOTION_KINDS,
    RENT_UNITS,
    SERVICE_KINDS,
    SOWING_METHODS,
} from '@/lib/assistant/page-forms';
import { WALL_TIME_PATTERN } from '@/lib/calendar-day-key';
import { OVERRIDE_COMMODITIES } from '@/lib/market/price-override-denominations';
import {
    CreateAssetMaintenanceSchema,
    CreateAssetSchema,
    CreateKnowledgeArticleSchema,
    CreateLocationSchema,
    InviteMemberSchema,
    UpdateEvidenceSchema,
    UpdateLogEntrySchema,
    UpdateMemberCertificatesSchema,
} from '@/lib/schemas';

import { CalendarDay, ChosenParcel, saidFieldsFrom, STOCK_UNIT_KEYS } from './draft-fields';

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
const EXPECTED_YIELD = { ...saidFieldsFrom(SetExpectedYieldSchema, ['commodity', 'kgPerDca'], 'SetExpectedYieldSchema'), kgPerDca: z.number().positive().max(20_000) };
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
const LEASE = {
    ...saidFieldsFrom(
        ParcelLeaseSchema,
        ['lessorName', 'lessorEik', 'kind', 'documentRef', 'notes'],
        'ParcelLeaseSchema',
    ),
    // The body takes any unit and refuses leva later. Here leva cannot be said.
    rentAmount: z.number().finite().min(0).max(1_000_000),
    rentUnit: z.enum(RENT_UNITS),
    startDate: CalendarDay,
    endDate: CalendarDay,
    chosenParcel: Chosen,
};
const LAND_OWNER = {
    ...saidFieldsFrom(LandOwnerSchema, ['fullName', 'address', 'phone', 'notes'], 'LandOwnerSchema'),
    deceasedAt: CalendarDay,
};
const LAND_PROPERTY = {
    ...saidFieldsFrom(
        LandPropertySchema,
        ['cadastralId', 'areaDca', 'locality', 'landCategory'],
        'LandPropertySchema',
    ),
    chosenParcel: Chosen,
};
const BLOCK = { ...saidFieldsFrom(CreateLocationSchema, ['name'], 'CreateLocationSchema'), name: ShortWords };
const FARM_DETAILS = {
    ...saidFieldsFrom(
        UpdateFarmProfileSchema,
        [
            'producerName',
            'address',
            'municipality',
            'settlement',
            'agricultureDirectorateCity',
            'registrationPlace',
            'registrationEkatte',
            'odbhCity',
        ],
        'UpdateFarmProfileSchema',
    ),
    sizeDca: z.number().finite().positive().max(10_000_000),
    // A list in the body, one line with commas on the form.
    grainProduced: z.string().min(1).max(500),
};
const PRODUCT = {
    ...saidFieldsFrom(
        CreateItemSchema,
        ['name', 'category', 'reorderLevel', 'quarantinePeriodDays', 'activeIngredient', 'pppRegistrationNo'],
        'CreateItemSchema',
    ),
    chosenUnit: Chosen,
};

const MEMBER_INVITE = {
    ...saidFieldsFrom(InviteMemberSchema, ['email'], 'InviteMemberSchema'),
    role: z.enum(MEMBER_ROLES).optional(),
};
const MEMBER_CERTIFICATES = {
    ...saidFieldsFrom(
        UpdateMemberCertificatesSchema,
        ['applicatorCertNo', 'agronomistName', 'agronomistCertNo'],
        'UpdateMemberCertificatesSchema',
    ),
    chosenMember: Chosen,
};
const EVIDENCE = {
    ...saidFieldsFrom(UpdateEvidenceSchema, ['title', 'content', 'folder'], 'UpdateEvidenceSchema'),
    // Sent to an address of its own, `EvidenceRetentionSchema`, as an instant.
    retentionUntil: CalendarDay.optional(),
};
const ARTICLE = {
    ...saidFieldsFrom(CreateKnowledgeArticleSchema, ['title', 'category', 'summary', 'content'], 'CreateKnowledgeArticleSchema'),
};
/** Whole hours, as the form offers them and as ЕПОРД rounds to. */
const Hour = z.number().int().min(0).max(24);
/** One product: the form adds the others. It sends instants made of the day and the hours. */
const EPORD = {
    sprayDay: CalendarDay.optional(),
    fromHour: Hour.optional(),
    toHour: Hour.optional(),
    productName: ShortWords.optional(),
    dosePerDka: z.number().positive().max(100_000).optional(),
    doseUnit: z.string().min(1).max(20).optional(),
};

const RENT_PAYMENT = {
    ...saidFieldsFrom(LeasePaymentSchema, ['seasonYear'], 'LeasePaymentSchema'),
    amountPaid: z.number().finite().positive().max(1_000_000_000),
    chosenLease: Chosen,
};
const DIARY_ENTRY = {
    ...saidFieldsFrom(UpdateLogEntrySchema, ['title', 'status', 'notes'], 'UpdateLogEntrySchema'),
    occurredOn: CalendarDay,
    costAmount: z.number().finite().min(0).max(1_000_000_000),
};
const PUBLIC_PAGE = {
    ...saidFieldsFrom(UpdateFarmBrandSchema, ['displayName', 'tagline', 'about'], 'UpdateFarmBrandSchema'),
    // The body takes any words. Another spelling would never be found by region.
    oblast: z.string().refine((name) => OBLASTS.includes(name), 'Use one of the 28 oblasts'),
    // A list in the body, one line with commas on the form.
    crops: z.string().min(1).max(500),
};

const WallTime = z.string().regex(WALL_TIME_PATTERN, 'Use a time of the day, HH:MM');
const AGRI_EVENT = {
    ...saidFieldsFrom(
        CreateAgriEventSchema,
        ['title', 'place', 'url', 'description'],
        'CreateAgriEventSchema',
    ),
    // The body falls back to a fair, which would rename the kind of a saved one.
    category: z.enum(EVENT_KINDS),
    // Two instants in the body, made of these four on the form.
    startDate: CalendarDay,
    startTime: WallTime,
    endDate: CalendarDay,
    endTime: WallTime,
};
const PROMOTION = {
    ...saidFieldsFrom(
        CreatePromotionSchema,
        ['companyName', 'title', 'body', 'ctaUrl'],
        'CreatePromotionSchema',
    ),
    // As above: the body falls back to a service.
    category: z.enum(PROMOTION_KINDS),
    validFrom: CalendarDay,
    validTo: CalendarDay,
};
const COMPANY = saidFieldsFrom(
    UpdateCompanySchema,
    ['name', 'eik', 'websiteUrl', 'contactName', 'contactEmail', 'contactPhone', 'notes'],
    'UpdateCompanySchema',
);
/** As the form takes it: whole cents, and never nothing. */
const TypedPrice = z
    .number()
    .positive()
    .max(100_000)
    .refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-6, 'At most two decimals');
/** A list in the body, one figure for each commodity on the form. */
const DAY_PRICES = {
    priceDay: CalendarDay,
    ...Object.fromEntries(OVERRIDE_COMMODITIES.map((commodity) => [commodity, TypedPrice] as const)),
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
    expected_yield: draftOf('expected_yield', EXPECTED_YIELD),
    season: draftOf('season', SEASON),
    crop_plan: draftOf('crop_plan', CROP_PLAN),
    variety: draftOf('variety', VARIETY),
    lease: draftOf('lease', LEASE),
    land_owner: draftOf('land_owner', LAND_OWNER),
    land_property: draftOf('land_property', LAND_PROPERTY),
    block: draftOf('block', BLOCK),
    farm_details: draftOf('farm_details', FARM_DETAILS),
    product: draftOf('product', PRODUCT),
    member_invite: draftOf('member_invite', MEMBER_INVITE),
    member_certificates: draftOf('member_certificates', MEMBER_CERTIFICATES),
    evidence: draftOf('evidence', EVIDENCE),
    article: draftOf('article', ARTICLE),
    epord: draftOf('epord', EPORD),
    rent_payment: draftOf('rent_payment', RENT_PAYMENT),
    diary_entry: draftOf('diary_entry', DIARY_ENTRY),
    public_page: draftOf('public_page', PUBLIC_PAGE),
    agri_event: draftOf('agri_event', AGRI_EVENT),
    promotion: draftOf('promotion', PROMOTION),
    company: draftOf('company', COMPANY),
    day_prices: draftOf('day_prices', DAY_PRICES),
} as const;

export const PageFormDraftSchema = z.discriminatedUnion('form', [
    PAGE_FORM_DRAFTS.machine,
    PAGE_FORM_DRAFTS.service,
    PAGE_FORM_DRAFTS.contract,
    PAGE_FORM_DRAFTS.delivery,
    PAGE_FORM_DRAFTS.bin,
    PAGE_FORM_DRAFTS.yield,
    PAGE_FORM_DRAFTS.expected_yield,
    PAGE_FORM_DRAFTS.season,
    PAGE_FORM_DRAFTS.crop_plan,
    PAGE_FORM_DRAFTS.variety,
    PAGE_FORM_DRAFTS.lease,
    PAGE_FORM_DRAFTS.land_owner,
    PAGE_FORM_DRAFTS.land_property,
    PAGE_FORM_DRAFTS.block,
    PAGE_FORM_DRAFTS.farm_details,
    PAGE_FORM_DRAFTS.product,
    PAGE_FORM_DRAFTS.member_invite,
    PAGE_FORM_DRAFTS.member_certificates,
    PAGE_FORM_DRAFTS.evidence,
    PAGE_FORM_DRAFTS.article,
    PAGE_FORM_DRAFTS.epord,
    PAGE_FORM_DRAFTS.rent_payment,
    PAGE_FORM_DRAFTS.diary_entry,
    PAGE_FORM_DRAFTS.public_page,
    PAGE_FORM_DRAFTS.agri_event,
    PAGE_FORM_DRAFTS.promotion,
    PAGE_FORM_DRAFTS.company,
    PAGE_FORM_DRAFTS.day_prices,
]);

// ── What the model may say, one tool per part of the farm ──────────

/** The person's own words for something saved: a name, or part of one. */
const Words = z.string().min(1).max(200);
const Tonnes = z.number().finite().positive().max(1_000_000);

export const MACHINE_FORMS = ['machine', 'service'] as const satisfies readonly PageFormName[];
export const GRAIN_FORMS = ['contract', 'delivery', 'bin', 'yield', 'expected_yield'] as const satisfies readonly PageFormName[];
export const PLANNING_FORMS = ['season', 'crop_plan', 'variety'] as const satisfies readonly PageFormName[];
export const RENT_FORMS = ['lease', 'land_owner', 'land_property', 'rent_payment'] as const satisfies readonly PageFormName[];
export const FARM_FORMS = [
    'block',
    'farm_details',
    'member_invite',
    'member_certificates',
    'public_page',
] as const satisfies readonly PageFormName[];
export const DOCUMENT_FORMS = ['evidence', 'article', 'epord'] as const satisfies readonly PageFormName[];
/** Apart from the papers: the diary can be switched off for a farm, and they cannot. */
export const DIARY_FORMS = ['diary_entry'] as const satisfies readonly PageFormName[];
export const PRODUCT_FORMS = ['product'] as const satisfies readonly PageFormName[];
/** Agrent's own staff, on the platform farm. */
export const STAFF_FORMS = ['agri_event', 'promotion', 'company', 'day_prices'] as const satisfies readonly PageFormName[];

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
        kgPerDca: z.number().finite(),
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

export const RentFormToolArgs = z
    .object({
        correct: Words,
        blockName: Words,
        parcelNumber: Words,
        lessor: Words,
        lessorEik: z.string().min(1).max(20),
        leaseKind: z.enum(LEASE_KINDS),
        rent: z.number().finite().min(0),
        rentUnit: z.enum(RENT_UNITS),
        startDate: CalendarDay,
        endDate: CalendarDay,
        documentNumber: z.string().min(1).max(120),
        name: Words,
        address: z.string().min(1).max(300),
        phone: z.string().min(1).max(40),
        deceasedOn: CalendarDay,
        cadastralId: z.string().min(1).max(40),
        areaDca: z.number().finite().positive(),
        locality: z.string().min(1).max(120),
        landCategory: z.string().min(1).max(40),
        lease: Words,
        rentYear: z.number().int(),
        amount: z.number().finite().positive(),
        notes: z.string().min(1).max(1000),
    })
    .partial()
    .extend({ form: z.enum(RENT_FORMS) })
    .strict();

export const FarmFormToolArgs = z
    .object({
        name: Words,
        farmName: z.string().min(1).max(300),
        address: z.string().min(1).max(500),
        municipality: Words,
        settlement: Words,
        agricultureDirectorateCity: Words,
        registrationPlace: Words,
        registrationEkatte: z.string().min(1).max(20),
        odbhCity: Words,
        areaDca: z.number().finite().positive(),
        crops: z.string().min(1).max(500),
        email: z.string().email().max(254),
        role: z.enum(MEMBER_ROLES),
        member: Words,
        applicatorCertificate: z.string().min(1).max(120),
        agronomist: Words,
        agronomistCertificate: z.string().min(1).max(120),
        publicName: z.string().min(1).max(120),
        slogan: z.string().min(1).max(200),
        aboutFarm: z.string().min(1).max(2000),
        oblast: z.string().min(1).max(80),
    })
    .partial()
    .extend({ form: z.enum(FARM_FORMS) })
    .strict();

export const DocumentFormToolArgs = z
    .object({
        correct: Words,
        title: Words,
        topic: z.string().min(1).max(120),
        summary: z.string().min(1).max(2000),
        contents: z.string().min(1).max(20_000),
        folder: z.string().min(1).max(120),
        keepUntil: CalendarDay,
        day: CalendarDay,
        fromHour: Hour,
        toHour: Hour,
        productName: Words,
        dose: z.number().positive().max(100_000),
        doseUnit: z.string().min(1).max(20),
    })
    .partial()
    .extend({ form: z.enum(DOCUMENT_FORMS) })
    .strict();

export const DiaryFormToolArgs = z
    .object({
        correct: Words,
        title: z.string().min(1).max(500),
        entryStatus: z.enum(ENTRY_STATUSES),
        day: CalendarDay,
        contents: z.string().min(1).max(20_000),
        cost: z.number().finite().min(0),
    })
    .partial()
    .extend({ form: z.enum(DIARY_FORMS) })
    .strict();

export const ProductFormToolArgs = z
    .object({
        name: Words,
        category: z.enum(PRODUCT_CATEGORIES),
        unit: z.enum(STOCK_UNIT_KEYS),
        warnBelow: z.number().finite().min(0),
        quarantineDays: z.number().int().min(0),
        activeIngredient: Words,
        registrationNumber: z.string().min(1).max(120),
    })
    .partial()
    .extend({ form: z.enum(PRODUCT_FORMS) })
    .strict();

export const StaffFormToolArgs = z
    .object({
        correct: Words,
        title: z.string().min(1).max(300),
        eventKind: z.enum(EVENT_KINDS),
        startDate: CalendarDay,
        startTime: WallTime,
        endDate: CalendarDay,
        endTime: WallTime,
        place: z.string().min(1).max(300),
        link: z.string().min(1).max(2000),
        contents: z.string().min(1).max(4000),
        supplier: Words,
        promotionKind: z.enum(PROMOTION_KINDS),
        name: Words,
        eik: z.string().min(1).max(40),
        contactName: Words,
        email: z.string().email().max(320),
        phone: z.string().min(1).max(60),
        notes: z.string().min(1).max(4000),
        day: CalendarDay,
        wheat: TypedPrice,
        barley: TypedPrice,
        maize: TypedPrice,
        sunflower: TypedPrice,
        rapeseed: TypedPrice,
        urea: TypedPrice,
        ammoniumNitrate: TypedPrice,
        map: TypedPrice,
        dap: TypedPrice,
        diesel: TypedPrice,
    })
    .partial()
    .extend({ form: z.enum(STAFF_FORMS) })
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
    expected_yield: { crop: 'commodity', kgPerDca: 'kgPerDca' },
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
    lease: {
        lessor: 'lessorName',
        lessorEik: 'lessorEik',
        leaseKind: 'kind',
        rent: 'rentAmount',
        rentUnit: 'rentUnit',
        startDate: 'startDate',
        endDate: 'endDate',
        documentNumber: 'documentRef',
        notes: 'notes',
    },
    land_owner: {
        name: 'fullName',
        address: 'address',
        phone: 'phone',
        deceasedOn: 'deceasedAt',
        notes: 'notes',
    },
    land_property: {
        cadastralId: 'cadastralId',
        areaDca: 'areaDca',
        locality: 'locality',
        landCategory: 'landCategory',
    },
    block: { name: 'name' },
    farm_details: {
        farmName: 'producerName',
        address: 'address',
        municipality: 'municipality',
        settlement: 'settlement',
        agricultureDirectorateCity: 'agricultureDirectorateCity',
        registrationPlace: 'registrationPlace',
        registrationEkatte: 'registrationEkatte',
        odbhCity: 'odbhCity',
        areaDca: 'sizeDca',
        crops: 'grainProduced',
    },
    member_invite: { email: 'email', role: 'role' },
    member_certificates: {
        applicatorCertificate: 'applicatorCertNo',
        agronomist: 'agronomistName',
        agronomistCertificate: 'agronomistCertNo',
    },
    evidence: { title: 'title', contents: 'content', folder: 'folder', keepUntil: 'retentionUntil' },
    article: { title: 'title', topic: 'category', summary: 'summary', contents: 'content' },
    epord: {
        day: 'sprayDay',
        fromHour: 'fromHour',
        toHour: 'toHour',
        productName: 'productName',
        dose: 'dosePerDka',
        doseUnit: 'doseUnit',
    },
    product: {
        name: 'name',
        category: 'category',
        warnBelow: 'reorderLevel',
        quarantineDays: 'quarantinePeriodDays',
        activeIngredient: 'activeIngredient',
        registrationNumber: 'pppRegistrationNo',
    },
    rent_payment: { rentYear: 'seasonYear', amount: 'amountPaid' },
    diary_entry: { title: 'title', entryStatus: 'status', day: 'occurredOn', contents: 'notes', cost: 'costAmount' },
    public_page: { publicName: 'displayName', slogan: 'tagline', aboutFarm: 'about', oblast: 'oblast', crops: 'crops' },
    agri_event: {
        title: 'title',
        eventKind: 'category',
        startDate: 'startDate',
        startTime: 'startTime',
        endDate: 'endDate',
        endTime: 'endTime',
        place: 'place',
        link: 'url',
        contents: 'description',
    },
    promotion: {
        supplier: 'companyName',
        title: 'title',
        promotionKind: 'category',
        contents: 'body',
        link: 'ctaUrl',
        startDate: 'validFrom',
        endDate: 'validTo',
    },
    company: {
        name: 'name',
        eik: 'eik',
        link: 'websiteUrl',
        contactName: 'contactName',
        email: 'contactEmail',
        phone: 'contactPhone',
        notes: 'notes',
    },
    day_prices: {
        day: 'priceDay',
        wheat: 'wheat',
        barley: 'barley',
        maize: 'maize',
        sunflower: 'sunflower',
        rapeseed: 'rapeseed',
        urea: 'urea',
        ammoniumNitrate: 'ammonium-nitrate',
        map: 'map',
        dap: 'dap',
        diesel: 'diesel',
    },
};

/** What is looked up before it goes into the form: the tool's words → the field. */
export const RECORD_FIELDS: Readonly<Record<PageFormName, Readonly<Record<string, string>>>> = {
    machine: {},
    service: { machine: 'chosenMachine' },
    contract: {},
    delivery: { contract: 'chosenContract' },
    bin: {},
    yield: { blockName: 'chosenBlock' },
    expected_yield: {},
    season: {},
    crop_plan: {
        crop: 'chosenCrop',
        season: 'chosenSeason',
        blockName: 'chosenBlock',
        parcelNumber: 'chosenParcel',
    },
    variety: { crop: 'chosenCrop' },
    lease: { parcelNumber: 'chosenParcel' },
    land_owner: {},
    land_property: { parcelNumber: 'chosenParcel' },
    block: {},
    farm_details: {},
    product: { unit: 'chosenUnit' },
    member_invite: {},
    member_certificates: { member: 'chosenMember' },
    evidence: {},
    article: {},
    epord: {},
    rent_payment: { lease: 'chosenLease' },
    diary_entry: {},
    public_page: {},
    agri_event: {},
    promotion: {},
    company: {},
    day_prices: {},
};

/**
 * Words that only help to find a record the form does have: the block a parcel
 * is in, on a form that asks for the parcel alone.
 */
export const HELPING_WORDS: Readonly<Partial<Record<PageFormName, readonly string[]>>> = {
    lease: ['blockName'],
    land_property: ['blockName'],
};

/** What the form cannot change once the record is saved. */
export const FIXED_WHEN_SAVED: Readonly<Partial<Record<PageFormName, readonly string[]>>> = {
    lease: ['parcelNumber', 'blockName'],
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
    expected_yield: { commodity: 'crop' },
    season: { name: 'what the season is called' },
    crop_plan: { chosenCrop: 'crop' },
    variety: { chosenCrop: 'crop', name: 'name of the variety' },
    lease: { chosenParcel: 'which parcel', lessorName: 'whose land it is' },
    land_owner: { fullName: 'the name of the owner' },
    land_property: { cadastralId: 'the cadastral number' },
    block: { name: 'what the block is called' },
    farm_details: {},
    // The form starts on «pesticide», so what it is cannot be left to the form.
    product: { name: 'what the product is called', category: 'what kind of product it is' },
    member_invite: { email: 'the email address' },
    member_certificates: { chosenMember: 'whose certificates they are' },
    // Only a saved document has a form to fill, so the document has to be found.
    evidence: { record: 'which document is to be changed (put it in `correct`; a new one starts with its file)' },
    article: { title: 'what the article is called' },
    epord: {},
    rent_payment: { chosenLease: 'which lease', amountPaid: 'how much was paid' },
    // Only a saved entry has this form, so the entry has to be found.
    diary_entry: { record: 'which entry is to be changed (put it in `correct`; new work is prepared as a treatment or an activity)' },
    public_page: {},
    agri_event: { title: 'what the event is called', startDate: 'which day it is' },
    promotion: { companyName: 'whose promotion it is', title: 'its title' },
    company: { record: 'which company is to be changed (put it in `correct`; a new one comes with its first promotion)' },
    day_prices: {},
};

export function missingPageFormItems(form: PageFormName, draft: Readonly<Record<string, unknown>>): string[] {
    if (draft.record !== undefined) return [];
    return Object.entries(NEEDED[form]).flatMap(([field, words]) => (draft[field] === undefined ? [words] : []));
}

/** Held by a test: every form belongs to exactly one tool. */
export const TOOL_FORMS = [
    MACHINE_FORMS,
    GRAIN_FORMS,
    PLANNING_FORMS,
    RENT_FORMS,
    FARM_FORMS,
    PRODUCT_FORMS,
    DOCUMENT_FORMS,
    DIARY_FORMS,
    STAFF_FORMS,
] as const;
