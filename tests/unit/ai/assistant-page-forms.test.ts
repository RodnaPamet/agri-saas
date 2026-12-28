/**
 * The web forms the assistant fills, held to what the browser and the server
 * both know about them (#3891).
 *
 * Three lists describe one form: the fields the browser reads
 * (`PAGE_FORM`), the draft the server builds (`PAGE_FORM_DRAFTS`) and the body
 * the form sends. A field that is in one and not in another is a value the
 * person said and never sees on the form.
 */
import { AGRI_EVENT_CATEGORIES, CreateAgriEventSchema } from '@/app-layer/schemas/agri-event.schemas';
import { CreateItemSchema } from '@/app-layer/schemas/catalog.schemas';
import { EpordNoticeInputSchema, EpordProductSchema } from '@/app-layer/schemas/epord-notice.schemas';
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
import { LeasePaymentSchema, TenantLeaseCreateSchema } from '@/app-layer/schemas/lease.schemas';
import {
    CreateCropPlanSchema,
    CreateCropVarietySchema,
    CreateSeasonSchema,
} from '@/app-layer/schemas/planning.schemas';
import { PriceOverrideDaySchema } from '@/app-layer/schemas/market-manual.schemas';
import { CreatePromotionSchema, PROMOTION_CATEGORIES, UpdateCompanySchema } from '@/app-layer/schemas/promotion-admin.schemas';
import {
    FIXED_WHEN_SAVED,
    HELPING_WORDS,
    PAGE_FORM_DRAFTS,
    RECORD_FIELDS,
    TOOL_FORMS,
    VALUE_FIELDS,
} from '@/app-layer/ai/assistant/page-form-draft';
import actions from '@/generated/assistant-actions.json';
import {
    BIN_KINDS,
    CONTRACT_TYPES,
    ENTRY_STATUSES,
    EVENT_KINDS,
    LEASE_KINDS,
    MACHINE_TYPES,
    MEMBER_ROLES,
    PAGE_FORM,
    PAGE_FORMS,
    type PageFormName,
    pageOfForm,
    PRODUCT_CATEGORIES,
    PROMOTION_KINDS,
    readPageForm,
    RENT_UNITS,
    SERVICE_KINDS,
    SOWING_METHODS,
} from '@/lib/assistant/page-forms';
import { OVERRIDE_COMMODITIES } from '@/lib/market/price-override-denominations';
import {
    CreateAssetMaintenanceSchema,
    CreateAssetSchema,
    CreateKnowledgeArticleSchema,
    CreateLocationSchema,
    EvidenceRetentionSchema,
    InviteMemberSchema,
    UpdateEvidenceSchema,
    UpdateLogEntrySchema,
    UpdateMemberCertificatesSchema,
} from '@/lib/schemas';

const keysOf = (schema: unknown) => Object.keys((schema as { shape: Record<string, unknown> }).shape);

/** Every value a choice of a body takes. */
const keysOfEnum = (schema: unknown) => {
    const { options, unwrap } = schema as { options?: string[]; unwrap?: () => unknown };
    if (options) return [...options].sort();
    return [...(unwrap!.call(schema) as { options: string[] }).options].sort();
};

const BODY: Record<PageFormName, unknown> = {
    machine: CreateAssetSchema,
    service: CreateAssetMaintenanceSchema,
    contract: CreateContractSchema,
    delivery: CreateGrainDeliverySchema,
    bin: CreateBinSchema,
    yield: CreateYieldRecordSchema,
    expected_yield: SetExpectedYieldSchema,
    season: CreateSeasonSchema,
    crop_plan: CreateCropPlanSchema,
    variety: CreateCropVarietySchema,
    lease: TenantLeaseCreateSchema,
    land_owner: LandOwnerSchema,
    land_property: LandPropertySchema,
    block: CreateLocationSchema,
    farm_details: UpdateFarmProfileSchema,
    product: CreateItemSchema,
    member_invite: InviteMemberSchema,
    member_certificates: UpdateMemberCertificatesSchema,
    // Two addresses: the document, and until when it is kept.
    evidence: UpdateEvidenceSchema.extend(EvidenceRetentionSchema.shape),
    article: CreateKnowledgeArticleSchema,
    // The notice with the fields of one product, which it sends as a list.
    epord: EpordNoticeInputSchema.extend(EpordProductSchema.shape),
    rent_payment: LeasePaymentSchema,
    diary_entry: UpdateLogEntrySchema,
    public_page: UpdateFarmBrandSchema,
    agri_event: CreateAgriEventSchema,
    promotion: CreatePromotionSchema,
    company: UpdateCompanySchema,
    day_prices: PriceOverrideDaySchema,
};

/** Fields the form turns into something else: the draft's name → the body's. */
const STANDS_FOR: Readonly<Record<string, string>> = {
    chosenCrop: 'cropTypeId',
    chosenSeason: 'seasonId',
    chosenBlock: 'locationId',
    chosenParcel: 'parcelId',
    chosenUnit: 'defaultUnitId',
    areaDca: 'areaHa',
    sizeDca: 'sizeHa',
    doneOn: 'openedAt',
    nextDueOn: 'nextDueAt',
    sprayDay: 'startAt',
    fromHour: 'startAt',
    toHour: 'endAt',
    startDate: 'startsAt',
    startTime: 'startsAt',
    endDate: 'endsAt',
    endTime: 'endsAt',
    occurredOn: 'occurredAt',
    priceDay: 'date',
    ...Object.fromEntries(OVERRIDE_COMMODITIES.map((commodity) => [commodity, 'prices'])),
};
/** Named by the address the form posts to, not by its body. */
const IN_THE_ADDRESS = new Set(['chosenMachine', 'chosenContract', 'chosenMember', 'chosenLease']);

describe('the fields of the web forms', () => {
    it.each(PAGE_FORMS)('%s: the browser reads exactly what the server drafts', (form) => {
        const drafted = keysOf(PAGE_FORM_DRAFTS[form]).filter((k) => !['form', 'web', 'record'].includes(k));
        expect(drafted.length).toBeGreaterThan(0);
        expect(drafted.sort()).toEqual(Object.keys(PAGE_FORM[form].fields).sort());
        expect(keysOf(PAGE_FORM_DRAFTS[form]).includes('record')).toBe(PAGE_FORM[form].edit !== undefined);
    });

    it.each(PAGE_FORMS)('%s: a draft adds nothing that was not said, such as a default of the body', (form) => {
        expect(PAGE_FORM_DRAFTS[form].parse({ form })).toEqual({ form });
    });

    it.each(PAGE_FORMS)('%s: every field is one its body takes', (form) => {
        const body = keysOf(BODY[form]);
        const lost = Object.keys(PAGE_FORM[form].fields)
            .filter((field) => !IN_THE_ADDRESS.has(field))
            .filter((field) => !body.includes(field) && !body.includes(STANDS_FOR[field] ?? field));
        expect(lost).toEqual([]);
    });

    it.each(PAGE_FORMS)('%s: everything the model can say lands in a field, and every field can be said', (form) => {
        const said = [...Object.values(VALUE_FIELDS[form]), ...Object.values(RECORD_FIELDS[form])];
        expect(new Set(said).size).toBe(said.length);
        expect(said.sort()).toEqual(Object.keys(PAGE_FORM[form].fields).sort());
    });

    it('a helping word is never a field, and what is fixed once saved is a word of the form', () => {
        for (const [form, words] of Object.entries(HELPING_WORDS)) {
            const said = { ...VALUE_FIELDS[form as PageFormName], ...RECORD_FIELDS[form as PageFormName] };
            expect(words.filter((w) => w in said)).toEqual([]);
        }
        for (const [form, words] of Object.entries(FIXED_WHEN_SAVED)) {
            const said = { ...VALUE_FIELDS[form as PageFormName], ...RECORD_FIELDS[form as PageFormName] };
            const helping = HELPING_WORDS[form as PageFormName] ?? [];
            expect(words.filter((w) => !(w in said) && !helping.includes(w))).toEqual([]);
        }
    });

    it('no form has a place for a national number, or rent in leva', () => {
        const fields = PAGE_FORMS.flatMap((form) => Object.keys(PAGE_FORM[form].fields));
        expect(fields.filter((f) => /egn/i.test(f))).toEqual([]);
        // Numbers staff verify the farm by: sent for checking on their own, never filled in.
        expect(Object.keys(PAGE_FORM.farm_details.fields).filter((f) => f === 'eik' || f === 'urn')).toEqual([]);
        expect(RENT_UNITS.filter((u) => /лв/.test(u))).toEqual([]);
        expect(readPageForm({ form: 'lease', rentAmount: 50, rentUnit: 'лв/дка' })).toBeNull();
        expect(readPageForm({ form: 'lease', rentAmount: 50, rentUnit: '€/дка' })).not.toBeNull();
    });

    it('exactly the platform pages are for Agrent\'s staff, and all of them for administrators', () => {
        const staff = PAGE_FORMS.filter((form) => PAGE_FORM[form].staffOnly);
        expect(staff).toEqual(PAGE_FORMS.filter((form) => PAGE_FORM[form].add.startsWith('platform.')));
        expect(staff.length).toBeGreaterThan(0);
        expect(staff.filter((form) => !PAGE_FORM[form].adminOnly)).toEqual([]);
    });

    it('a promotion has no place for the permit number: whoever publishes it reads it themselves', () => {
        expect(keysOf(CreatePromotionSchema)).toContain('pppRegistrationNo');
        expect(Object.keys(PAGE_FORM.promotion.fields)).not.toContain('pppRegistrationNo');
    });

    it('the choices are the ones the bodies know', () => {
        const base = {
            machine: { name: 'x' },
            contract: { counterparty: 'x', commodity: 'x', volumeTonnes: 1 },
            bin: { name: 'x', capacityTonnes: 1 },
            plan: { seasonId: 's', cropTypeId: 'c', name: 'x', firstSowDate: '2027-04-01' },
        };
        for (const type of MACHINE_TYPES) expect(CreateAssetSchema.safeParse({ ...base.machine, type }).success).toBe(true);
        for (const kind of SERVICE_KINDS) expect(CreateAssetMaintenanceSchema.safeParse({ kind }).success).toBe(true);
        for (const type of CONTRACT_TYPES) expect(CreateContractSchema.shape.type.safeParse(type).success).toBe(true);
        for (const kind of BIN_KINDS) expect(CreateBinSchema.shape.kind.safeParse(kind).success).toBe(true);
        for (const method of SOWING_METHODS) expect(CreateCropPlanSchema.safeParse({ ...base.plan, method }).success).toBe(true);
        expect([...LEASE_KINDS].sort()).toEqual(keysOfEnum(TenantLeaseCreateSchema.shape.kind));
        expect([...PRODUCT_CATEGORIES].sort()).toEqual(keysOfEnum(CreateItemSchema.shape.category));
        expect([...ENTRY_STATUSES].sort()).toEqual(keysOfEnum(UpdateLogEntrySchema.shape.status));
        expect(EVENT_KINDS).toEqual(AGRI_EVENT_CATEGORIES);
        expect(PROMOTION_KINDS).toEqual(PROMOTION_CATEGORIES);
        expect(CreateBinSchema.shape.kind.safeParse('SHELF').success).toBe(false);
        // Every role but the owner's: nobody is handed the farm by a sentence.
        expect([...MEMBER_ROLES, 'OWNER'].sort()).toEqual(keysOfEnum(InviteMemberSchema.shape.role));
    });

    it('every form belongs to one tool, and names actions the register has', () => {
        expect(TOOL_FORMS.flat().sort()).toEqual([...PAGE_FORMS].sort());
        const known = new Map(actions.actions.map((a) => [a.key, a.way]));
        for (const form of PAGE_FORMS) {
            const { add, edit } = PAGE_FORM[form];
            for (const key of [add, ...(edit ? [edit] : [])]) expect([key, known.get(key)]).toEqual([key, 'FORM']);
        }
    });
});

const START = {
    service: { form: 'service', chosenMachine: { id: 'a1', label: 'Комбайн' }, kind: 'SERVICE', doneOn: '2026-12-20', cost: 300 },
} as const;

describe('a start as it is read back', () => {
    it('a whole draft becomes a start, and says which page has the form', () => {
        const start = readPageForm({ ...START.service, web: '/assets/a1' });
        expect(start).toEqual({
            form: 'service',
            values: { chosenMachine: { id: 'a1', label: 'Комбайн' }, kind: 'SERVICE', doneOn: '2026-12-20', cost: 300 },
        });
        expect(pageOfForm(start!)).toBe('/assets/a1');
    });

    it('a correction opens the page of the record it corrects', () => {
        const record = { id: 'b7', label: 'Силоз 3' };
        expect(pageOfForm({ form: 'bin', record, values: { capacityTonnes: 500 } })).toBe('/grain/bins/b7');
        expect(pageOfForm({ form: 'bin', values: { name: 'Силоз 4' } })).toBe('/grain/bins');
    });

    it.each<[string, unknown]>([
        ['nothing', null],
        ['a form nobody has', { form: 'greenhouse', name: 'x' }],
        ['a field that is not on the form', { ...START.service, tonnes: 4 }],
        ['a name every object has', { ...START.service, constructor: 'x' }],
        ['a choice that is not one', { ...START.service, kind: 'PAINT' }],
        ['a day that is not one', { ...START.service, doneOn: '20.12.2026' }],
        ['a number as text', { ...START.service, cost: '300' }],
        ['an id that is a path', { ...START.service, chosenMachine: { id: '../admin', label: 'x' } }],
        ['a correction where there is none', { ...START.service, record: { id: 'm1', label: 'x' } }],
    ])('%s is no start at all', (_what, draft) => {
        expect(readPageForm(START.service)).not.toBeNull();
        expect(readPageForm(draft)).toBeNull();
    });
});
