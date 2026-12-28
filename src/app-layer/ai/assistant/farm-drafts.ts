/**
 * Preparing the web forms of the farm (#3891): machines, grain, planning, rent,
 * its blocks, details and people, the products of the store, and its papers: a
 * document, an article, a notice to the beekeepers; a payment of rent, a diary
 * entry and the public page. On the platform farm also
 * what Agrent's own staff write: events, promotions, advertisers, day prices.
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
 * is not among what they were told goes to the model. So do a lease, a land
 * owner, a member of the farm, a document, a promotion and an advertiser.
 *
 * @module app-layer/ai/assistant/farm-drafts
 */
import type { AiToolDef } from '@/app-layer/ai/provider/types';
import type { RequestContext } from '@/app-layer/types';
import { listAgriEventsForConsole } from '@/app-layer/usecases/agri-events';
import { listAssets } from '@/app-layer/usecases/asset';
import { listUnits } from '@/app-layer/usecases/catalog';
import { listContracts } from '@/app-layer/usecases/contract';
import { listCropPlans, listCropTypes, listSeasons } from '@/app-layer/usecases/crop-planning';
import { listEvidence } from '@/app-layer/usecases/evidence';
import { listBins } from '@/app-layer/usecases/grain-bin';
import { listLogEntriesPaginated } from '@/app-layer/usecases/journal';
import { listLandOwners } from '@/app-layer/usecases/land-owners';
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import { listTenantLeases } from '@/app-layer/usecases/parcel-lease';
import { listAllPromotions, listCompanies } from '@/app-layer/usecases/promotion-admin';
import { listYieldRecords } from '@/app-layer/usecases/yield-record';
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
    type PageFormRecord,
    pageOfForm,
    PRODUCT_CATEGORIES,
    PROMOTION_KINDS,
    readPageForm,
    RENT_UNITS,
    SERVICE_KINDS,
    SOWING_METHODS,
} from '@/lib/assistant/page-forms';
import { isPlatformTenant } from '@/lib/auth/platform-support';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { isFeatureEnabled } from '@/lib/feature-flags';
import { z } from 'zod';

import { STOCK_UNIT_KEYS } from './draft-fields';
import { blocksCalled, matching } from './open-screen';
import {
    DIARY_FORMS,
    DOCUMENT_FORMS,
    FARM_FORMS,
    FIXED_WHEN_SAVED,
    GRAIN_FORMS,
    HELPING_WORDS,
    MACHINE_FORMS,
    missingPageFormItems,
    PLANNING_FORMS,
    PRODUCT_FORMS,
    RECORD_FIELDS,
    RENT_FORMS,
    STAFF_FORMS,
    VALUE_FIELDS,
} from './page-form-draft';
import { PERSON_NOTE, resolvePerson } from './people';
import { cropOf, fold, parcelsCalled, resolveOneParcel } from './place';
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

/** Said to name a field, and not part of what any record is called. */
const PLACE_WORDS = new Set(['блок', 'блока', 'парцел', 'парцела', 'имот', 'имота', 'нива', 'нивата', 'номер']);

/** «2» is a whole number, never a piece of 12; a word may be the start of a longer one. */
const holds = (text: string, word: string) =>
    /\d/.test(word) ? text.split(/[\s,()]+/).includes(word) : text.includes(word);

/**
 * The records the words fit: by name first, then those that hold every word
 * said somewhere («пшеницата от Север» is a crop and a block).
 */
function fitting(options: readonly Candidate[], said: string): Candidate[] {
    const named = matching(options, said);
    const byId = new Map(options.map((o) => [o.id, o]));
    if (named.length > 0) return named.flatMap((n) => byId.get(n.id) ?? []);
    const words = fold(said)
        .split(/[\s,]+/)
        .filter((w) => (w.length > 2 || /\d/.test(w)) && !PLACE_WORDS.has(w));
    if (words.length < 2) return [];
    return options.filter((o) => {
        const all = [o.name, ...(o.also ?? [])].map((n) => fold(n ?? '')).join(' ');
        return words.every((w) => holds(all, w));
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

/** The blocks of the parcels these words could mean. */
async function blocksOfParcels(ctx: RequestContext, said: string): Promise<{ id: string; name: string }[]> {
    const parcels = parcelsCalled(await listParcelPlaceOptions(ctx), said);
    return [...new Map(parcels.map((p) => [p.locationId, p.locationName]))].map(([id, name]) => ({ id, name }));
}

async function blockCalled(ctx: RequestContext, said: string): Promise<Looked> {
    let blocks: readonly { readonly id: string; readonly name: string }[] = await blocksCalled(ctx, said);
    // «От Юг 1 излязоха 62 тона»: a parcel's name, and the form takes its block (#3904).
    if (blocks.length === 0) blocks = await blocksOfParcels(ctx, said);
    const one = theOne(
        blocks.map((b) => ({ id: b.id, label: b.name })),
        said,
        'Ask which block is meant.',
        'The farm has no such block. Ask for its name.',
    );
    if ('refusal' in one) return one;
    return { record: { id: one.id, label: blocks[0]?.name ?? said } };
}

async function leaseCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const leases = await listTenantLeases(ctx);
    return chosen(
        leases.map((l) => ({
            id: l.id,
            name: l.lessorName,
            also: [l.parcel.name, l.parcel.location.name, l.documentRef],
        })),
        said,
        'Ask for the parcel, or for the number of the contract.',
        'No lease fits these words. Ask whose land it is and which parcel.',
    );
}

/**
 * The lease a payment is for. One whose rent is paid out to each owner has no
 * such form: it is paid on «Рента за година», a person at a time.
 */
async function leasePaidCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const looked = await leaseCalled(ctx, said);
    if ('refusal' in looked) return looked;
    const lease = (await listTenantLeases(ctx)).find((l) => l.id === looked.record.id);
    if (!lease?.paidPerPerson) return looked;
    return {
        refusal: {
            prepared: false,
            note: 'The rent of this lease is paid to each owner separately, on the page «Рента за година». Open that screen instead.',
        },
    };
}

const EntryRow = z.object({ id: z.string(), title: z.string(), occurredAt: z.coerce.date() });
/** How far back an entry is looked for: the most one read of the diary gives. */
const ENTRIES_READ = 100;

/** An entry somebody wrote by hand. The diary's list gives those alone. */
async function entryCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const { items } = await listLogEntriesPaginated(ctx, { limit: ENTRIES_READ });
    return chosen(
        z.array(EntryRow).parse(items).map((e) => {
            const day = bgDay(new Date(dayKeyInTz(e.occurredAt, FARM_TIME_ZONE)));
            return { id: e.id, name: e.title, also: [day], label: `${e.title}, ${day}` };
        }),
        said,
        'Ask for the title and the day.',
        'None of the latest diary entries fits these words. Ask for its title, or open the diary.',
    );
}

async function landOwnerCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const owners = await listLandOwners(ctx);
    return chosen(
        owners.map((o) => ({ id: o.id, name: o.fullName })),
        said,
        'Ask for the whole name, or have the person choose on the page «Ренти».',
        'No land owner is written down under that name. Ask for it again, or offer to add them.',
    );
}

/** One of the farm's people. The model hears back only the words it was given. */
async function memberCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const person = await resolvePerson(ctx, said);
    if (person.id === null) {
        return {
            refusal: { prepared: false, note: `${PERSON_NOTE[person.why]} Or have the person choose on the page «Членове и роли».` },
        };
    }
    return { record: { id: person.id, label: said } };
}

const DocumentRow = z.object({ id: z.string(), title: z.string() });

async function evidenceCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const documents = z.array(DocumentRow).parse(await listEvidence(ctx));
    return chosen(
        documents.map((d) => ({ id: d.id, name: d.title })),
        said,
        'Ask for the whole title of the document.',
        'No saved document has that title. Ask for it again.',
    );
}

/**
 * The three below read what belongs to the whole of Agrent, not to a farm, and
 * their usecases leave it to the caller to ask who is reading. So
 * `preparePageForm` asks first (`staffOnly`), and nothing else may call them.
 */
async function eventCalled(_ctx: RequestContext, said: string): Promise<Looked> {
    const { upcoming, past } = await listAgriEventsForConsole();
    return chosen(
        [...upcoming, ...past].map((e) => {
            const day = bgDay(new Date(dayKeyInTz(new Date(e.startsAt), FARM_TIME_ZONE)));
            return { id: e.id, name: e.title, also: [e.place, day], label: `${e.title}, ${day}` };
        }),
        said,
        'Ask for the title and the day.',
        'No event in the calendar fits these words. Ask for its title.',
    );
}

async function promotionCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const promotions = await listAllPromotions(ctx);
    return chosen(
        promotions.map((p) => ({ id: p.id, name: p.title, also: [p.companyName] })),
        said,
        'Ask for the whole title, or whose promotion it is.',
        'No promotion fits these words. Ask for its title.',
    );
}

async function companyCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const companies = await listCompanies(ctx);
    return chosen(
        companies.map((c) => ({ id: c.id, name: c.name, also: [c.eik] })),
        said,
        'Ask for the whole name of the company, or its ЕИК.',
        'No advertiser is called that. Ask for the name again.',
    );
}

/** The unit is one of the catalogue's own keys, so it is there or the catalogue is not. */
async function unitCalled(ctx: RequestContext, said: string): Promise<Looked> {
    const unit = (await listUnits(ctx)).find((u) => u.key === said);
    if (unit === undefined) {
        return { refusal: { prepared: false, note: 'That unit is not available. Leave it out: the person picks it on the form.' } };
    }
    return { record: { id: unit.id, label: unit.symbol } };
}

const FIND: Readonly<Record<string, (ctx: RequestContext, said: string) => Promise<Looked>>> = {
    chosenMachine: machineCalled,
    chosenContract: contractCalled,
    chosenCrop: cropCalled,
    chosenSeason: seasonCalled,
    chosenBlock: blockCalled,
    chosenUnit: unitCalled,
    chosenMember: memberCalled,
    chosenLease: leasePaidCalled,
};

/** What `correct` looks among, for the forms that change a saved record. */
const SAVED: Partial<Record<PageFormName, (ctx: RequestContext, said: string) => Promise<Looked>>> = {
    machine: machineCalled,
    contract: contractCalled,
    bin: binCalled,
    yield: yieldCalled,
    season: seasonCalled,
    crop_plan: planCalled,
    lease: leaseCalled,
    land_owner: landOwnerCalled,
    evidence: evidenceCalled,
    diary_entry: entryCalled,
    agri_event: eventCalled,
    promotion: promotionCalled,
    company: companyCalled,
};

/** A parcel brings its block, which some forms ask for first. */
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

/** The forms that exist for this farm: those of Agrent's staff only on the platform one. */
export function pageFormsFor(ctx: RequestContext, opens: readonly PageFormName[]): readonly PageFormName[] {
    return isPlatformTenant(ctx.tenantSlug) ? opens : opens.filter((form) => !PAGE_FORM[form].staffOnly);
}

/** What the model is told, for it to say why. */
export const NO_FORM_FOR_THEM = 'This person may not record this on the farm, so the form does not open for them. Say so.';

export async function preparePageForm(
    ctx: RequestContext,
    said: PageFormWords,
    opens: readonly PageFormName[],
): Promise<PrepareResult> {
    const { form, correct, ...words } = said;
    // Asked here again: this is what stands before the finders of the staff records.
    if (!pageFormsFor(ctx, opens).includes(form)) return { prepared: false, note: 'This version of the app does not open that form.' };
    if (!ctx.permissions.canWrite) {
        return { prepared: false, note: NO_FORM_FOR_THEM };
    }
    if (PAGE_FORM[form].adminOnly && !ctx.permissions.canAdmin) {
        return { prepared: false, note: 'Only an owner or an administrator of the farm has this form. Say so.' };
    }
    // The key is written out: a guard reads every key the app asks about from its call.
    if (PAGE_FORM[form].flag !== undefined && !(await isFeatureEnabled('social.public-profile', ctx.userId))) {
        return { prepared: false, note: 'This page is not available for this farm at the moment. Say so.' };
    }
    const values = VALUE_FIELDS[form];
    const records = RECORD_FIELDS[form];
    const given = Object.entries(words).flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const]));
    const helping = HELPING_WORDS[form] ?? [];
    const strange = given
        .filter(([name]) => !(name in values) && !(name in records) && !helping.includes(name))
        .map(([name]) => name);
    if (strange.length > 0) {
        return { prepared: false, note: `The form «${form}» has no place for: ${strange.join(', ')}. Leave it out, and say so.` };
    }

    const fixed = correct === undefined ? [] : (FIXED_WHEN_SAVED[form] ?? []).filter((name) => words[name] !== undefined);
    if (fixed.length > 0) {
        return {
            prepared: false,
            note: `A saved record of this kind keeps its ${fixed.join(' and ')}. If they only say WHICH record is meant, put them in \`correct\`.`,
        };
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
        for (const [field, record] of Object.entries(place.fields)) {
            if (field in PAGE_FORM[form].fields) draft[field] = record;
        }
        looked.add('parcelNumber').add('blockName');
    } else if (typeof blockName === 'string' && helping.includes('blockName')) {
        return { prepared: false, missing: ['which parcel in that block'], understood };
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
    if (given.length === 0) return { prepared: false, missing: ['what to write in it'], understood };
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
    expected_yield: 'expected_yield = what the farm EXPECTS a crop to yield, before the harvest, for the calculator («очаквам 550 кила пшеница от декар»): crop, kgPerDca',
    yield: 'yield = a recorded yield, already harvested: blockName, crop, day, tonnes, moisturePct, areaDca',
    season: 'season = a planning season: name, startDate, endDate',
    crop_plan: 'crop_plan = what is to be sown: name, crop, season, blockName, parcelNumber, method, firstSowDate, successions, intervalDays, notes',
    variety: 'variety = a new variety of a crop: crop, name, daysToMaturity',
    lease: 'lease = land the farm rents: parcelNumber, blockName, lessor, lessorEik (only of a company), leaseKind, rent, rentUnit, startDate, endDate, documentNumber, notes',
    land_owner: 'land_owner = a person who owns land the farm works: name, address, phone, deceasedOn, notes',
    land_property: 'land_property = one property from the cadastre: cadastralId, areaDca, locality, landCategory, parcelNumber and blockName (the farm\'s parcel it lies in)',
    block: 'block = a new block of land, without its map: name',
    farm_details: 'farm_details = what the farm\'s documents print, one form for the whole farm: farmName, address, municipality, settlement, agricultureDirectorateCity, registrationPlace, registrationEkatte, odbhCity, areaDca, crops',
    product: 'product = a new product for the store, before any delivery of it: name, category, unit, warnBelow, quarantineDays, activeIngredient, registrationNumber',
    member_invite: 'member_invite = an invitation to somebody who is NOT in the farm yet, which the person sends: email, role. To change the role of a member, open farm.members with open_screen instead',
    member_certificates: 'member_certificates = the certificates of somebody already in the farm: member, applicatorCertificate, agronomist, agronomistCertificate',
    evidence: 'evidence = a document already saved in «Доказателства» («доказателството за…», how long it is kept or valid): correct, title, contents (its description), folder, keepUntil',
    article: 'article = an article or an instruction («напиши статия», «инструкция за…») for the farm\'s own library: title, topic, summary, contents',
    epord: 'epord = a notice to the beekeepers before spraying (ЕПОРД): day, fromHour, toHour, productName, dose, doseUnit. The parcels are marked on the form',
    rent_payment: 'rent_payment = rent the farm paid under a lease: lease, rentYear (the year it is for, only when said), amount in the unit of that lease (euro, or kg when the rent is grain)',
    diary_entry: 'diary_entry = a correction of an entry somebody wrote in the diary by hand, never of a treatment or of field work: correct, title, entryStatus, day, contents (all of the new text), cost',
    public_page: 'public_page = the words of the farm\'s public page, which the person publishes separately: publicName, slogan, aboutFarm, oblast, crops',
    agri_event: 'agri_event = an event in the calendar every farm sees: title, eventKind, startDate, startTime, endDate, endTime, place, link, contents',
    promotion: 'promotion = an advertiser\'s promotion, which the person publishes separately: supplier, title, promotionKind, contents, link, startDate, endDate. The permit number of a plant protection product is written by the person on the form: say so when it is one',
    company: 'company = an advertiser already on the list: correct, name, eik, link (its website), contactName, email, phone, notes',
    day_prices: 'day_prices = prices the staff type for one day, shown to every farm: day, wheat, barley, maize, sunflower, rapeseed, urea, ammoniumNitrate, map, dap, diesel. Only the prices that were said',
};

const day = (description: string) => ({ type: 'string', description: `${description}, YYYY-MM-DD, only when said.` });
const text = (description: string) => ({ type: 'string', description });
const number = (description: string) => ({ type: 'number', description });

const tonnePrice = (what: string) => number(`${what}, EUR for a tonne, at most two decimals. Never converted.`);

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
    kgPerDca: number('The yield expected, kg from one decare. «5 тона от хектар» is 500.'),
    areaDca: number('Decares. Hectares times 10.'),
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
    notes: text('Anything else that was said. Never a national number (ЕГН).'),
    lessor: text('Whose land it is, by name.'),
    lessorEik: text('The ЕИК of the company that lets it.'),
    leaseKind: { type: 'string', enum: [...LEASE_KINDS], description: 'ARENDA аренда, NAEM наем.' },
    rent: number('The rent for ONE decare in a year.'),
    rentUnit: { type: 'string', enum: [...RENT_UNITS], description: 'Euro or kilograms for a decare. Leva are never converted: ask for the euro.' },
    documentNumber: text('The number of the contract.'),
    address: text('The address, as said.'),
    phone: text('The phone number, as said.'),
    deceasedOn: day('The day the owner died'),
    cadastralId: text('The cadastral number, «12345.67.89».'),
    locality: text('The местност.'),
    landCategory: text('The category of the land, «трета».'),
    farmName: text('The name of the producer.'),
    municipality: text('The municipality.'),
    settlement: text('The town or the village.'),
    agricultureDirectorateCity: text('The town of the regional agriculture directorate (ОДЗ).'),
    registrationPlace: text('Where the farm is registered.'),
    registrationEkatte: text('The ЕКАТТЕ code of that place.'),
    odbhCity: text('The town of the regional food safety directorate (ОДБХ).'),
    crops: text('What it grows, with commas between.'),
    category: { type: 'string', enum: [...PRODUCT_CATEGORIES], description: 'What kind of product it is.' },
    unit: { type: 'string', enum: [...STOCK_UNIT_KEYS], description: 'What it is counted in: kg кг, g г, t тон, l литър, ml мл, each брой.' },
    warnBelow: number('Warn when less than this is left.'),
    quarantineDays: { type: 'integer', description: 'The карантинен срок in days.' },
    activeIngredient: text('The active ingredient.'),
    registrationNumber: text('The number of the product\'s permit.'),
    email: text('The email address exactly as said. Never made up from a name.'),
    role: { type: 'string', enum: [...MEMBER_ROLES], description: 'Only when said. MECHANISATOR drives and sees only their own tasks.' },
    member: text('The person\'s name as said.'),
    applicatorCertificate: text('The number of the certificate for working with plant protection products.'),
    agronomist: text('The name of the agronomist.'),
    agronomistCertificate: text('The number of the agronomist\'s certificate.'),
    title: text('The title.'),
    topic: text('The category it is filed under.'),
    summary: text('A summary of one or two sentences.'),
    contents: text('The text itself, in the person\'s words. Plain text.'),
    folder: text('The folder it is kept in.'),
    keepUntil: day('Until when it is to be kept'),
    fromHour: { type: 'integer', description: 'The hour the spraying starts, 0 to 23.' },
    toHour: { type: 'integer', description: 'The hour it ends, 1 to 24.' },
    productName: text('The product to be sprayed, as said.'),
    dose: number('The dose for one decare.'),
    doseUnit: text('The unit of the dose: «мл», «л», «г», «кг».'),
    lease: text('The lease in the person\'s words: whose land it is, the parcel, or its number.'),
    rentYear: { type: 'integer', description: 'The year the rent is for.' },
    amount: number('How much was paid.'),
    entryStatus: { type: 'string', enum: [...ENTRY_STATUSES], description: 'PLANNED, or DONE.' },
    publicName: text('The name visitors see.'),
    slogan: text('One line under the name.'),
    aboutFarm: text('What the page says about the farm, in the person\'s words.'),
    oblast: { type: 'string', enum: [...OBLASTS], description: 'The oblast.' },
    eventKind: { type: 'string', enum: [...EVENT_KINDS], description: 'What kind of event it is.' },
    startTime: text('The time it starts, HH:MM, Bulgarian time.'),
    endTime: text('The time it ends, HH:MM, Bulgarian time.'),
    place: text('Where it is held.'),
    link: text('The whole address, starting with https://. Never made up from a name.'),
    supplier: text('The company whose promotion it is, by name.'),
    promotionKind: { type: 'string', enum: [...PROMOTION_KINDS], description: 'What it is for.' },
    eik: text('The ЕИК of the company.'),
    contactName: text('The person to talk to there.'),
    wheat: tonnePrice('Wheat'),
    barley: tonnePrice('Barley'),
    maize: tonnePrice('Maize'),
    sunflower: tonnePrice('Sunflower'),
    rapeseed: tonnePrice('Rapeseed'),
    urea: tonnePrice('Urea (карбамид)'),
    ammoniumNitrate: tonnePrice('Ammonium nitrate (амониева селитра)'),
    map: tonnePrice('MAP (моноамониев фосфат)'),
    dap: tonnePrice('DAP (диамониев фосфат)'),
    diesel: number('Diesel, EUR for a LITRE, at most two decimals. Never converted.'),
};

export type PageFormTool =
    | 'propose_machine_form'
    | 'propose_grain_form'
    | 'propose_planning_form'
    | 'propose_rent_form'
    | 'propose_farm_form'
    | 'propose_product_form'
    | 'propose_document_form'
    | 'propose_diary_form'
    | 'propose_staff_form';

const TOOLS: Readonly<Record<PageFormTool, { readonly forms: readonly PageFormName[]; readonly about: string }>> = {
    propose_machine_form: { forms: MACHINE_FORMS, about: 'about the farm\'s machines' },
    propose_grain_form: { forms: GRAIN_FORMS, about: 'about grain: contracts, deliveries, silos, yields, the yield expected of a crop' },
    propose_planning_form: { forms: PLANNING_FORMS, about: 'about planning the crops' },
    propose_rent_form: { forms: RENT_FORMS, about: 'about rented land: leases, payments of rent, land owners, their properties' },
    propose_farm_form: { forms: FARM_FORMS, about: 'about the farm itself' },
    propose_product_form: { forms: PRODUCT_FORMS, about: 'for a product of the store' },
    propose_document_form: { forms: DOCUMENT_FORMS, about: 'for the farm\'s papers' },
    propose_diary_form: { forms: DIARY_FORMS, about: 'for the diary' },
    propose_staff_form: { forms: STAFF_FORMS, about: 'of Agrent\'s own staff, for all farms' },
};

/** The forms of a tool that the calling app opens. */
export function formsOf(tool: PageFormTool, opens: readonly PageFormName[]): readonly PageFormName[] {
    return TOOLS[tool].forms.filter((form) => opens.includes(form));
}

/** One of these tools, with only the forms the app opens and only their fields. */
export function pageFormDef(tool: PageFormTool, forms: readonly PageFormName[]): AiToolDef {
    const fields = new Set(
        forms.flatMap((f) => [
            ...Object.keys(RECORD_FIELDS[f]),
            ...Object.keys(VALUE_FIELDS[f]),
            ...(HELPING_WORDS[f] ?? []),
        ]),
    );
    const corrected = forms.filter((f) => PAGE_FORM[f].edit !== undefined);
    return {
        name: tool,
        description:
            `PREPARE a form ${TOOLS[tool].about} for the person to look over and save themselves. Saves NOTHING. `
            + `Forms: ${forms.map((f) => WORDS[f]).join('; ')}. Fill in only what was said. `
            + (corrected.length === 0
                ? ''
                : `To change a saved one (${corrected.join(', ')}) put the words that name it in \`correct\`, and only the changed values: `
                    + 'it is found here, so do not look for it with another tool first. ')
                + 'Call it at once, even with a name alone. '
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
