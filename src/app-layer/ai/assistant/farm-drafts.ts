/**
 * Preparing the web forms of the farm's machines, grain and planning (#3891).
 *
 * The person's words become the values of one form: what was said as it was
 * said, and the machine, the contract, the season, the crop or the block it is
 * about looked up among the farm's own. Two that fit are asked about. Nothing
 * is written: the form opens filled and the person saves it.
 *
 * `correct` names a saved record to change. Then only what was said to change
 * travels, and the form keeps everything else as it is stored.
 *
 * What is read here is read only to tell the records apart. A contract goes
 * back by the words the person used for it, because the name of the other side
 * is not among what they were told goes to the model.
 *
 * @module app-layer/ai/assistant/farm-drafts
 */
import type { AiToolDef } from '@/app-layer/ai/provider/types';
import type { RequestContext } from '@/app-layer/types';
import { listAssets } from '@/app-layer/usecases/asset';
import { listContracts } from '@/app-layer/usecases/contract';
import { listCropPlans, listCropTypes, listSeasons } from '@/app-layer/usecases/crop-planning';
import { listBins } from '@/app-layer/usecases/grain-bin';
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import { listYieldRecords } from '@/app-layer/usecases/yield-record';
import {
    BIN_KINDS,
    CONTRACT_TYPES,
    MACHINE_TYPES,
    PAGE_FORM,
    type PageFormName,
    type PageFormRecord,
    pageOfForm,
    readPageForm,
    SERVICE_KINDS,
    SOWING_METHODS,
} from '@/lib/assistant/page-forms';
import { z } from 'zod';

import { blocksCalled, matching } from './open-screen';
import {
    GRAIN_FORMS,
    MACHINE_FORMS,
    missingPageFormItems,
    PLANNING_FORMS,
    RECORD_FIELDS,
    VALUE_FIELDS,
} from './page-form-draft';
import { cropOf, fold, resolveOneParcel } from './place';
import { cropName, type PrepareResult, theOne } from './prepare-result';
import { proposeDraft } from './propose';

/** What a tool sends: which form, perhaps a saved record to correct, and the words. */
export type PageFormWords = { readonly form: PageFormName; readonly correct?: string }
    & Readonly<Record<string, string | number | undefined>>;

type Looked = { readonly record: PageFormRecord } | { readonly refusal: PrepareResult };

/** `listAssets` types its rows by id alone. Parsed, so that a renamed column fails here. */
const MachineRow = z.object({
    id: z.string(),
    name: z.string(),
    manufacturer: z.string().nullish(),
    model: z.string().nullish(),
    serialNumber: z.string().nullish(),
});

interface Candidate {
    readonly id: string;
    readonly name: string;
    readonly also?: readonly (string | null)[];
    /** What to call it in a question. Left out when it may not go to the model. */
    readonly label?: string;
}

/**
 * The records the words fit: by name first, then those that hold every word
 * said somewhere («пшеницата от Север» is a crop and a block).
 */
function fitting(options: readonly Candidate[], said: string): Candidate[] {
    const named = matching(options, said);
    const byId = new Map(options.map((o) => [o.id, o]));
    if (named.length > 0) return named.flatMap((n) => byId.get(n.id) ?? []);
    const words = fold(said).split(' ').filter((w) => w.length > 2);
    if (words.length < 2) return [];
    return options.filter((o) => {
        const all = [o.name, ...(o.also ?? [])].map((n) => fold(n ?? '')).join(' ');
        return words.every((w) => all.includes(w));
    });
}

function chosen(options: readonly Candidate[], said: string, ask: string, nothing: string): Looked {
    const fit = fitting(options, said);
    const one = theOne(fit, said, ask, nothing);
    if ('refusal' in one) return one;
    return { record: { id: one.id, label: fit[0]?.label ?? said } };
}

/** «12.11.2026». The page the form is on prints days the same way. */
function bgDay(day: Date | null): string | null {
    return day === null ? null : day.toISOString().slice(0, 10).split('-').reverse().join('.');
}

async function machineCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const machines = z.array(MachineRow).parse(await listAssets(ctx));
    return chosen(
        machines.map((m) => ({
            id: m.id,
            name: m.name,
            also: [m.model ?? null, [m.manufacturer, m.model].filter(Boolean).join(' '), m.serialNumber ?? null],
            label: m.name,
        })),
        said,
        'Ask which machine is meant.',
        'No machine of the farm is called that. Ask for its name, or offer to add it.',
    );
}

async function contractCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const { rows } = await listContracts(ctx);
    return chosen(
        rows.map((c) => ({
            id: c.id,
            name: c.counterparty,
            also: [c.key, c.commodity, c.season?.name ?? null],
        })),
        said,
        'Ask for the number of the contract, or for whom it is with and the crop.',
        'No contract fits these words. Ask for its number or for whom it is with.',
    );
}

async function binCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const bins = await listBins(ctx);
    return chosen(
        bins.map((b) => ({ id: b.id, name: b.name, also: [b.key], label: b.name })),
        said,
        'Ask which bin is meant.',
        'No bin or store of the farm is called that. Ask for its name.',
    );
}

async function yieldCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const { rows } = await listYieldRecords(ctx);
    return chosen(
        rows.map((y) => ({
            id: y.id,
            name: y.location?.name ?? '',
            also: [y.commodity, y.season?.name ?? null, bgDay(y.harvestedAt)],
            label: [y.location?.name, y.commodity, bgDay(y.harvestedAt)].filter(Boolean).join(', '),
        })),
        said,
        'Ask for the block and the day.',
        'No recorded yield fits these words. Ask for the block, the crop or the day.',
    );
}

async function seasonCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const seasons = await listSeasons(ctx);
    return chosen(
        seasons.map((s) => ({ id: s.id, name: s.name, label: s.name })),
        said,
        'Ask which season is meant.',
        'The farm has no such season. Ask for its name, or offer to add it.',
    );
}

async function planCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const plans = await listCropPlans(ctx);
    return chosen(
        plans.map((p) => ({
            id: p.id,
            name: p.name,
            also: [p.cropType?.name ?? null, p.season?.name ?? null, p.location?.name ?? null],
            label: p.name,
        })),
        said,
        'Ask which crop plan is meant.',
        'No crop plan fits these words. Ask for its name.',
    );
}

/** «домати», «доматите» and «Домат» without what the number and the article add. */
function stem(name: string): string {
    return fold(name).replace(/(ите|та|ът|ят|те)$/, '').replace(/[аеиоуъюя]+$/, '');
}

/** A crop of the farm's planning list: by its name, or by the crop both names mean. */
async function cropCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const crops = await listCropTypes(ctx);
    const slug = cropOf(said);
    const same = crops.filter((c) => (slug === null ? stem(c.name) === stem(said) : cropOf(c.name) === slug));
    const options = matching(crops, said).length > 0 ? crops : same;
    return chosen(
        options.map((c) => ({ id: c.id, name: c.name, also: options === same ? [said] : [], label: c.name })),
        said,
        'Ask which crop is meant.',
        'The planning list has no such crop. Say that it can be added on the form itself.',
    );
}

async function blockCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const blocks = await blocksCalled(ctx, said);
    const one = theOne(
        blocks.map((b) => ({ id: b.id, label: b.name })),
        said,
        'Ask which block is meant.',
        'The farm has no such block. Ask for its name.',
    );
    if ('refusal' in one) return one;
    return { record: { id: one.id, label: blocks[0]?.name ?? said } };
}

const FIND: Readonly<Record<string, (ctx: RequestContext, said: string) => Promise<Looked>>> = {
    chosenMachine: machineCalled,
    chosenContract: contractCalled,
    chosenCrop: cropCalled,
    chosenSeason: seasonCalled,
    chosenBlock: blockCalled,
};

/** What `correct` looks among, for the forms that change a saved record. */
const SAVED: Partial<Record<PageFormName, (ctx: RequestContext, said: string) => Promise<Looked>>> = {
    machine: machineCalled,
    contract: contractCalled,
    bin: binCalled,
    yield: yieldCalled,
    season: seasonCalled,
    crop_plan: planCalled,
};

/** A plan's parcel brings its block, which the form asks for first. */
async function parcelAndBlock(
    ctx: RequestContext,
    words: { block?: string; parcel: string },
): Promise<{ readonly fields: Record<string, PageFormRecord> } | { readonly refusal: PrepareResult }> {
    const { parcel, unresolved } = await resolveOneParcel(ctx, words);
    if (parcel === null) return { refusal: { prepared: false, unresolved } };
    const row = (await listParcelPlaceOptions(ctx)).find((p) => p.id === parcel.id);
    return {
        fields: {
            chosenParcel: { id: parcel.id, label: parcel.label },
            ...(row ? { chosenBlock: { id: row.locationId, label: row.locationName } } : {}),
        },
    };
}

export async function preparePageForm(
    ctx: RequestContext,
    said: PageFormWords,
    opens: readonly PageFormName[],
): Promise<PrepareResult> {
    const { form, correct, ...words } = said;
    if (!opens.includes(form)) return { prepared: false, note: 'This version of the app does not open that form.' };
    if (!ctx.permissions.canWrite) {
        return { prepared: false, note: 'This person may only look at the farm, so the form does not open for them.' };
    }
    const values = VALUE_FIELDS[form];
    const records = RECORD_FIELDS[form];
    const given = Object.entries(words).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const]));
    const strange = given.filter(([name]) => !(name in values) && !(name in records)).map(([name]) => name);
    if (strange.length > 0) {
        return { prepared: false, note: `The form «${form}» has no place for: ${strange.join(', ')}. Leave it out, and say so.` };
    }

    const draft: Record<string, unknown> = { form };
    for (const [name, value] of given) {
        const field = values[name];
        if (field !== undefined) draft[field] = value;
    }
    // «пшеницата» is written on the form as the crop is called everywhere else.
    const crop = typeof draft.commodity === 'string' ? cropOf(draft.commodity) : null;
    if (crop !== null) draft.commodity = await cropName(crop);
    const understood = { ...draft };

    if (correct !== undefined) {
        const find = SAVED[form];
        if (find === undefined) {
            return { prepared: false, understood, note: 'This form only adds a new record. A saved one is changed on its own page: open the screen instead.' };
        }
        const saved = await find(ctx, correct);
        if ('refusal' in saved) return { ...saved.refusal, understood } as PrepareResult;
        draft.record = saved.record;
    }

    const { parcelNumber, blockName } = words;
    const looked = new Set<string>();
    if ('parcelNumber' in records && typeof parcelNumber === 'string') {
        const place = await parcelAndBlock(ctx, {
            parcel: parcelNumber,
            ...(typeof blockName === 'string' ? { block: blockName } : {}),
        });
        if ('refusal' in place) return { ...place.refusal, understood } as PrepareResult;
        Object.assign(draft, place.fields);
        looked.add('parcelNumber').add('blockName');
    }
    for (const [name, value] of given) {
        const field = records[name];
        const find = field === undefined ? undefined : FIND[field];
        if (field === undefined || find === undefined || looked.has(name)) continue;
        const one = await find(ctx, String(value));
        if ('refusal' in one) return { ...one.refusal, understood } as PrepareResult;
        draft[field] = one.record;
    }

    if (correct !== undefined && given.length === 0) {
        return { prepared: false, missing: ['what to change in it'], understood };
    }
    const missing = missingPageFormItems(form, draft);
    if (missing.length > 0) return { prepared: false, missing, understood };

    const start = readPageForm(draft);
    const outcome = start === null ? null : proposeDraft('page_form', { ...draft, web: pageOfForm(start) });
    if (!outcome?.ok || !outcome.proposal) {
        // A year of 3000 or a moisture of 400: the person said it, so it is asked about.
        return { prepared: false, understood, note: `The form does not take these values. ${outcome?.message ?? ''}`.trim() };
    }
    return { prepared: true, kind: 'page_form', draft: outcome.proposal.draft };
}

// ── What the model is told ─────────────────────────────────────────

const WORDS: Readonly<Record<PageFormName, string>> = {
    machine: 'machine = a tractor, combine, implement, vehicle or building: name, type, manufacturer, model, serialNumber, year, purchaseDate, cost (price paid)',
    service: 'service = a service, repair, inspection or breakdown of one machine: machine, work, doneOn, description, cost, meter, nextDueOn, nextDueMeter',
    contract: 'contract = a grain contract: counterparty, contractType, crop, tonnes, pricePerTonne, deliveryStart, deliveryEnd, contractNumber, terms',
    delivery: 'delivery = grain handed over under a contract: contract, day, tonnes, reference (weighbridge ticket)',
    bin: 'bin = a silo or a store for grain: name, storeKind, tonnes (its capacity)',
    yield: 'yield = a recorded yield: blockName, crop, day, tonnes, moisturePct, areaDca',
    season: 'season = a planning season: name, startDate, endDate',
    crop_plan: 'crop_plan = what is to be sown: name, crop, season, blockName, parcelNumber, method, firstSowDate, successions, intervalDays, notes',
    variety: 'variety = a new variety of a crop: crop, name, daysToMaturity',
};

const day = (description: string) => ({ type: 'string', description: `${description}, YYYY-MM-DD, only when said.` });
const text = (description: string) => ({ type: 'string', description });
const number = (description: string) => ({ type: 'number', description });

const PROPERTIES: Readonly<Record<string, object>> = {
    machine: text('The machine as the person named it.'),
    name: text('What it is to be called.'),
    type: { type: 'string', enum: [...MACHINE_TYPES], description: 'What it is.' },
    manufacturer: text('The make, «John Deere».'),
    model: text('The model.'),
    serialNumber: text('The serial number.'),
    year: { type: 'integer', description: 'The year it was made.' },
    purchaseDate: day('The day it was bought'),
    cost: number('In EUR. Never converted.'),
    work: { type: 'string', enum: [...SERVICE_KINDS], description: 'What was done.' },
    doneOn: day('The day it was done'),
    description: text('What was done, in the person\'s words.'),
    meter: number('Engine hours or kilometres then.'),
    nextDueOn: day('When the next service is due'),
    nextDueMeter: number('At how many hours or kilometres the next one is due.'),
    contract: text('The contract: its number, or whom it is with.'),
    counterparty: text('Whom the contract is with.'),
    contractType: { type: 'string', enum: [...CONTRACT_TYPES], description: 'SALE when the farm sells.' },
    contractNumber: text('Its number.'),
    tonnes: number('Tonnes. 1000 kg are one.'),
    pricePerTonne: number('EUR for a tonne. Never converted.'),
    deliveryStart: day('The first day for handing over'),
    deliveryEnd: day('The last day for handing over'),
    terms: text('The other terms, as said.'),
    day: day('The day it happened'),
    reference: text('The number of the weighbridge ticket or the note.'),
    storeKind: { type: 'string', enum: [...BIN_KINDS], description: 'BIN is a silo, STORAGE a shed.' },
    moisturePct: number('Moisture in percent.'),
    areaDca: number('Decares harvested. Hectares times 10.'),
    crop: text('The crop as the person named it.'),
    season: text('The season as the person named it.'),
    blockName: text('The block as the person named it, «Север».'),
    parcelNumber: text('The parcel\'s name or cadastral number.'),
    startDate: day('Its first day'),
    endDate: day('Its last day'),
    method: { type: 'string', enum: [...SOWING_METHODS], description: 'Sown straight in the field, or planted out.' },
    firstSowDate: day('The first sowing'),
    successions: { type: 'integer', description: 'How many sowings.' },
    intervalDays: { type: 'integer', description: 'Days between them.' },
    daysToMaturity: { type: 'integer', description: 'Days from sowing to harvest.' },
    notes: text('Anything else that was said.'),
};

export type PageFormTool = 'propose_machine_form' | 'propose_grain_form' | 'propose_planning_form';

const TOOLS: Readonly<Record<PageFormTool, { readonly forms: readonly PageFormName[]; readonly about: string }>> = {
    propose_machine_form: { forms: MACHINE_FORMS, about: 'about the farm\'s machines' },
    propose_grain_form: { forms: GRAIN_FORMS, about: 'about grain: contracts, deliveries, silos, yields' },
    propose_planning_form: { forms: PLANNING_FORMS, about: 'about planning the crops' },
};

/** The forms of a tool that the calling app opens. */
export function formsOf(tool: PageFormTool, opens: readonly PageFormName[]): readonly PageFormName[] {
    return TOOLS[tool].forms.filter((form) => opens.includes(form));
}

/** One of the three tools, with only the forms the app opens and only their fields. */
export function pageFormDef(tool: PageFormTool, forms: readonly PageFormName[]): AiToolDef {
    const fields = new Set(forms.flatMap((f) => [...Object.keys(RECORD_FIELDS[f]), ...Object.keys(VALUE_FIELDS[f])]));
    const corrected = forms.filter((f) => PAGE_FORM[f].edit !== undefined);
    return {
        name: tool,
        description:
            `PREPARE a form ${TOOLS[tool].about} for the person to look over and save themselves. Saves NOTHING. `
            + `Forms: ${forms.map((f) => WORDS[f]).join('; ')}. Fill in only what was said. `
            + (corrected.length === 0
                ? ''
                : `To change a saved one (${corrected.join(', ')}) put the words that name it in \`correct\`, and only the changed values. `)
            + 'Name everything in WORDS, never an id. While the result has `prepared: false`, ask what its '
            + '`missing`, `unresolved` or `note` says, in one short question, then call again with everything.',
        parameters: {
            type: 'object',
            properties: {
                form: { type: 'string', enum: [...forms] },
                ...(corrected.length === 0 ? {} : { correct: text('Words that name the saved record to change.') }),
                ...Object.fromEntries(Object.entries(PROPERTIES).filter(([name]) => fields.has(name))),
            },
            required: ['form'],
            additionalProperties: false,
        },
    };
}
