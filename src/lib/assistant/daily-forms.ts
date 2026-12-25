/**
 * The day's records the website can open filled (#3903): a spraying or a
 * fertilising, an expense, a delivery, a task, weeds, what a field grew, and a
 * listing on «Борса». The phone fills its own forms from the same drafts.
 *
 * Read like `page-forms.ts`: by the browser, plain data with no server
 * imports, and whole or not at all. `tests/unit/assistant-daily-forms.test.ts`
 * holds the fields here to the drafts the server sends.
 */
import type { PageFormRecord } from '@/lib/assistant/page-forms';

/** Somebody or something found by the person's own words, by its id. */
export interface FoundPerson {
    readonly id: string;
}

/** A parcel the server found; a treatment's says what grows there too. */
export interface ChosenParcel extends PageFormRecord {
    readonly crop?: string;
}

const FIELDS = {
    treatment: {
        kind: 'text',
        occurredOn: 'text',
        productName: 'text',
        fertilizerName: 'text',
        doseValue: 'number',
        targetNote: 'text',
        phenophase: 'text',
        pppRegistrationNo: 'text',
        quarantinePeriodDays: 'number',
        applicationTechnique: 'text',
        doseUnitLabel: 'text',
        chosenParcels: 'parcels',
    },
    cost: {
        category: 'text',
        amount: 'number',
        incurredOn: 'text',
        supplier: 'text',
        description: 'text',
        commodityCanonical: 'text',
        // Not the assistant's: the photo a line was read from (#3898).
        invoiceFileId: 'text',
    },
    stock_receipt: {
        quantity: 'number',
        unitCostAmount: 'number',
        totalCostAmount: 'number',
        supplier: 'text',
        receivedAt: 'text',
        productName: 'text',
        category: 'text',
        unitLabel: 'text',
        // Not the assistant's: the purchase is in the costs already (#3899).
        inCosts: 'flag',
    },
    task: {
        title: 'text',
        description: 'text',
        farmTaskType: 'text',
        dueOn: 'text',
        chosenParcels: 'parcels',
        assignee: 'person',
    },
    weeds: { weeds: 'texts', notes: 'text', observedOn: 'text', chosenParcel: 'record' },
    crop_season: {
        year: 'number',
        cropType: 'text',
        yieldKgPerDca: 'number',
        notes: 'text',
        sownOn: 'text',
        harvestedOn: 'text',
        chosenParcel: 'record',
    },
    listing: {
        side: 'text',
        kind: 'text',
        commodity: 'text',
        quantityTonnes: 'number',
        pricePerTonne: 'number',
        regionCode: 'text',
        description: 'text',
        expiresOn: 'text',
    },
} as const;

export type DailyFormName = keyof typeof FIELDS;
export const DAILY_FORMS = Object.keys(FIELDS) as DailyFormName[];
/** The names a draft may have, for the test that holds them to the server's. */
export const dailyFieldsOf = (form: DailyFormName): readonly string[] => Object.keys(FIELDS[form]);

interface FieldValue {
    text: string;
    number: number;
    flag: true;
    texts: readonly string[];
    record: PageFormRecord;
    parcels: readonly ChosenParcel[];
    person: FoundPerson;
}
type FieldKind = keyof FieldValue;
export type DailyValues<F extends DailyFormName> = {
    readonly [K in keyof (typeof FIELDS)[F]]?: (typeof FIELDS)[F][K] extends FieldKind
        ? FieldValue[(typeof FIELDS)[F][K]]
        : never;
};

const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TEXT = 20_000;

const isText = (value: unknown): value is string =>
    typeof value === 'string' && value !== '' && value.length <= MAX_TEXT;
const hasId = (value: unknown): value is FoundPerson =>
    typeof value === 'object' && value !== null && RECORD_ID.test(String((value as { id?: unknown }).id));
const isRecord = (value: unknown): value is PageFormRecord =>
    hasId(value) && isText((value as { label?: unknown }).label);

const READS: { readonly [K in FieldKind]: (value: unknown) => boolean } = {
    text: isText,
    number: (value) => typeof value === 'number' && Number.isFinite(value),
    flag: (value) => value === true,
    texts: (value) => Array.isArray(value) && value.every(isText),
    record: isRecord,
    parcels: (value) => Array.isArray(value) && value.every(isRecord),
    person: hasId,
};

/** The draft as values for its form. Null when any of it does not read. */
export function readDailyForm<F extends DailyFormName>(form: F, draft: unknown): DailyValues<F> | null {
    if (typeof draft !== 'object' || draft === null) return null;
    const fields = FIELDS[form] as Readonly<Record<string, FieldKind>>;
    for (const [name, value] of Object.entries(draft)) {
        if (!Object.hasOwn(fields, name) || !READS[fields[name]](value)) return null;
    }
    return draft as DailyValues<F>;
}

const PAGES: Readonly<Record<Exclude<DailyFormName, 'weeds' | 'crop_season'>, string>> = {
    treatment: '/journal',
    cost: '/grain/costs',
    stock_receipt: '/inventory',
    task: '/farm-tasks',
    listing: '/exchange',
};

/**
 * The page inside the farm that has the form. Null when there is none for this
 * draft: it does not say which parcel, or it is a sowing, which only the phone
 * records.
 */
export function pageOfDailyForm(form: DailyFormName, draft: unknown): string | null {
    if (form === 'treatment' && readDailyForm(form, draft)?.kind === 'SEED') return null;
    if (form !== 'weeds' && form !== 'crop_season') return readDailyForm(form, draft) && PAGES[form];
    const parcel = readDailyForm(form, draft)?.chosenParcel;
    return parcel ? `/parcels/${encodeURIComponent(parcel.id)}` : null;
}

export const isDailyForm = (kind: string): kind is DailyFormName => Object.hasOwn(FIELDS, kind);
