/**
 * The web forms the assistant fills, held to what the browser and the server
 * both know about them (#3891).
 *
 * Three lists describe one form: the fields the browser reads
 * (`PAGE_FORM`), the draft the server builds (`PAGE_FORM_DRAFTS`) and the body
 * the form sends. A field that is in one and not in another is a value the
 * person said and never sees on the form.
 */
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
import { PAGE_FORM_DRAFTS, RECORD_FIELDS, TOOL_FORMS, VALUE_FIELDS } from '@/app-layer/ai/assistant/page-form-draft';
import actions from '@/generated/assistant-actions.json';
import {
    BIN_KINDS,
    CONTRACT_TYPES,
    MACHINE_TYPES,
    PAGE_FORM,
    PAGE_FORMS,
    type PageFormName,
    pageOfForm,
    readPageForm,
    SERVICE_KINDS,
    SOWING_METHODS,
} from '@/lib/assistant/page-forms';
import { CreateAssetMaintenanceSchema, CreateAssetSchema } from '@/lib/schemas';

const keysOf = (schema: unknown) => Object.keys((schema as { shape: Record<string, unknown> }).shape);

const BODY: Record<PageFormName, unknown> = {
    machine: CreateAssetSchema,
    service: CreateAssetMaintenanceSchema,
    contract: CreateContractSchema,
    delivery: CreateGrainDeliverySchema,
    bin: CreateBinSchema,
    yield: CreateYieldRecordSchema,
    season: CreateSeasonSchema,
    crop_plan: CreateCropPlanSchema,
    variety: CreateCropVarietySchema,
};

/** Fields the form turns into something else: the draft's name → the body's. */
const STANDS_FOR: Readonly<Record<string, string>> = {
    chosenCrop: 'cropTypeId',
    chosenSeason: 'seasonId',
    chosenBlock: 'locationId',
    chosenParcel: 'parcelId',
    areaDca: 'areaHa',
    doneOn: 'openedAt',
    nextDueOn: 'nextDueAt',
};
/** Named by the address the form posts to, not by its body. */
const IN_THE_ADDRESS = new Set(['chosenMachine', 'chosenContract']);

describe('the fields of the web forms', () => {
    it.each(PAGE_FORMS)('%s: the browser reads exactly what the server drafts', (form) => {
        const drafted = keysOf(PAGE_FORM_DRAFTS[form]).filter((k) => !['form', 'web', 'record'].includes(k));
        expect(drafted.length).toBeGreaterThan(1);
        expect(drafted.sort()).toEqual(Object.keys(PAGE_FORM[form].fields).sort());
        expect(keysOf(PAGE_FORM_DRAFTS[form]).includes('record')).toBe(PAGE_FORM[form].edit !== undefined);
    });

    it.each(PAGE_FORMS)('%s: every field is one its body takes', (form) => {
        const body = keysOf(BODY[form]);
        const lost = Object.keys(PAGE_FORM[form].fields)
            .filter((field) => !IN_THE_ADDRESS.has(field))
            .filter((field) => !body.includes(STANDS_FOR[field] ?? field));
        expect(lost).toEqual([]);
    });

    it.each(PAGE_FORMS)('%s: everything the model can say lands in a field, and every field can be said', (form) => {
        const said = [...Object.values(VALUE_FIELDS[form]), ...Object.values(RECORD_FIELDS[form])];
        expect(new Set(said).size).toBe(said.length);
        expect(said.sort()).toEqual(Object.keys(PAGE_FORM[form].fields).sort());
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
        expect(CreateBinSchema.shape.kind.safeParse('SHELF').success).toBe(false);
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
        ['a form nobody has', { form: 'lease', name: 'x' }],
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
