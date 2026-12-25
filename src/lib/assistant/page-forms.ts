/**
 * The web forms the assistant can open filled in (#3891): a machine, its
 * service, a grain contract, a delivery, a bin, a yield, a season, a crop plan
 * and a variety.
 *
 * One kind of proposal for all of them (`page_form`), because they differ only
 * in which page they are on and which fields they have. The person looks the
 * form over and saves it themselves; opening it stores nothing.
 *
 * This file is read by the server, which prepares the draft, and by the
 * browser, which checks it again before filling a form from it. So it is plain
 * data with no server imports. `tests/unit/ai/assistant-page-forms.test.ts`
 * holds the fields here to the draft schemas, and those are held to the bodies
 * the forms send.
 */

export const PAGE_FORMS = [
    'machine',
    'service',
    'contract',
    'delivery',
    'bin',
    'yield',
    'season',
    'crop_plan',
    'variety',
] as const;
export type PageFormName = (typeof PAGE_FORMS)[number];

/** A saved record the form points at, by the name the person sees it under. */
export interface PageFormRecord {
    readonly id: string;
    readonly label: string;
}

/** What a field holds: words, a figure, a calendar day, a saved record, or one of a few choices. */
export type PageFormField = 'text' | 'number' | 'day' | 'record' | readonly string[];

export interface PageForm {
    /** Its actions in the registry of what the app can do, for a new record and for a saved one. */
    readonly add: string;
    readonly edit?: string;
    /** The page inside the farm that has the form for a new record. */
    readonly page: string;
    /** The page that corrects a saved one, when it is not the same. */
    readonly editPage?: string;
    readonly fields: Readonly<Record<string, PageFormField>>;
}

export const MACHINE_TYPES = [
    'TRACTOR',
    'HARVESTER',
    'IMPLEMENT',
    'VEHICLE',
    'IRRIGATION',
    'BUILDING',
    'STORAGE',
    'LIVESTOCK_EQUIPMENT',
    'TOOL',
    'OTHER',
] as const;
export const SERVICE_KINDS = ['SERVICE', 'REPAIR', 'INSPECTION', 'BREAKDOWN'] as const;
export const CONTRACT_TYPES = ['SALE', 'PURCHASE'] as const;
export const BIN_KINDS = ['BIN', 'STORAGE'] as const;
export const SOWING_METHODS = ['DIRECT_SOW', 'TRANSPLANT'] as const;

/** Any words. A constant, so that a field called `description` does not read as copy written here. */
const TEXT = 'text';

/** `{…}` in a page is the id of the record in that field of the draft. */
export const PAGE_FORM: Readonly<Record<PageFormName, PageForm>> = {
    machine: {
        add: 'machines.add',
        edit: 'machines.edit',
        page: '/assets',
        editPage: '/assets/{record}',
        fields: {
            name: TEXT,
            type: MACHINE_TYPES,
            manufacturer: TEXT,
            model: TEXT,
            serialNumber: TEXT,
            year: 'number',
            purchaseDate: 'day',
            purchaseCost: 'number',
        },
    },
    service: {
        add: 'machines.service-add',
        page: '/assets/{chosenMachine}',
        fields: {
            chosenMachine: 'record',
            kind: SERVICE_KINDS,
            doneOn: 'day',
            description: TEXT,
            cost: 'number',
            meterAtService: 'number',
            nextDueOn: 'day',
            nextDueMeter: 'number',
        },
    },
    contract: {
        add: 'grain.contract-add',
        edit: 'grain.contract-edit',
        page: '/grain/contracts',
        fields: {
            counterparty: TEXT,
            type: CONTRACT_TYPES,
            commodity: TEXT,
            volumeTonnes: 'number',
            pricePerTonne: 'number',
            deliveryStart: 'day',
            deliveryEnd: 'day',
            key: TEXT,
            terms: TEXT,
        },
    },
    delivery: {
        add: 'grain.delivery-add',
        page: '/grain/contracts',
        fields: { chosenContract: 'record', deliveredAt: 'day', tonnes: 'number', reference: TEXT },
    },
    bin: {
        add: 'grain.bin-add',
        edit: 'grain.bin-edit',
        page: '/grain/bins',
        editPage: '/grain/bins/{record}',
        fields: { name: TEXT, kind: BIN_KINDS, capacityTonnes: 'number' },
    },
    yield: {
        add: 'grain.yield-add',
        edit: 'grain.yield-edit',
        page: '/grain/yield',
        fields: {
            chosenBlock: 'record',
            commodity: TEXT,
            harvestedAt: 'day',
            grossTonnes: 'number',
            moisturePct: 'number',
            // Decares, as people count land here. The form keeps hectares.
            areaDca: 'number',
        },
    },
    season: {
        add: 'planning.season-add',
        edit: 'planning.season-edit',
        page: '/planning/seasons',
        fields: { name: TEXT, startDate: 'day', endDate: 'day' },
    },
    crop_plan: {
        add: 'planning.plan-add',
        edit: 'planning.plan-edit',
        page: '/planning',
        editPage: '/planning/{record}',
        fields: {
            name: TEXT,
            chosenCrop: 'record',
            chosenSeason: 'record',
            chosenBlock: 'record',
            chosenParcel: 'record',
            method: SOWING_METHODS,
            firstSowDate: 'day',
            successions: 'number',
            intervalDays: 'number',
            notes: TEXT,
        },
    },
    variety: {
        add: 'planning.crop-add',
        page: '/planning',
        fields: { chosenCrop: 'record', name: TEXT, daysToMaturity: 'number' },
    },
};

/** A filled form as it travels: which one, the saved record it corrects, and what was said. */
export interface PageFormStart {
    readonly form: PageFormName;
    /** Present when the form corrects this saved record. Absent for a new one. */
    readonly record?: PageFormRecord;
    readonly values: Readonly<Record<string, string | number | PageFormRecord>>;
}

/** The page inside the farm that has the form, with the ids in place. */
export function pageOfForm(start: PageFormStart): string {
    const { page, editPage } = PAGE_FORM[start.form];
    const path = start.record && editPage ? editPage : page;
    return path.replace(/\{(\w+)\}/g, (_, field: string) => {
        const record = field === 'record' ? start.record : start.values[field];
        if (typeof record !== 'object') throw new Error(`The form «${start.form}» needs a record in «${field}».`);
        return encodeURIComponent(record.id);
    });
}

const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** As long as the longest text one of these forms takes. */
const MAX_TEXT = 20_000;

function readRecord(value: unknown): PageFormRecord | null {
    if (typeof value !== 'object' || value === null) return null;
    const { id, label } = value as { id?: unknown; label?: unknown };
    if (typeof id !== 'string' || !RECORD_ID.test(id)) return null;
    if (typeof label !== 'string' || label === '' || label.length > 300) return null;
    return { id, label };
}

function readField(kind: PageFormField, value: unknown): string | number | PageFormRecord | null {
    if (kind === 'record') return readRecord(value);
    if (kind === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : null;
    if (typeof value !== 'string' || value === '' || value.length > MAX_TEXT) return null;
    if (kind === 'day') return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
    if (kind === TEXT) return value;
    return kind.includes(value) ? value : null;
}

/**
 * A draft of the server's, or whatever else was found in its place, as a start
 * for a form. Null when it is not one, whole: a form filled with half of what
 * was said looks like all of it.
 */
export function readPageForm(draft: unknown): PageFormStart | null {
    if (typeof draft !== 'object' || draft === null) return null;
    const { form: named, record: saved, web: _page, ...rest } = draft as Record<string, unknown>;
    const form = PAGE_FORMS.find((one) => one === named);
    if (form === undefined) return null;
    const { fields, edit } = PAGE_FORM[form];
    let record: PageFormRecord | undefined;
    if (saved !== undefined) {
        const read = edit === undefined ? null : readRecord(saved);
        if (read === null) return null;
        record = read;
    }
    const values: Record<string, string | number | PageFormRecord> = {};
    for (const [name, value] of Object.entries(rest)) {
        const kind = Object.hasOwn(fields, name) ? fields[name] : undefined;
        const read = kind === undefined ? null : readField(kind, value);
        if (read === null) return null;
        values[name] = read;
    }
    return { form, ...(record ? { record } : {}), values };
}
