/**
 * The web forms the assistant can open filled in (#3891): a machine, its
 * service, a grain contract, a delivery, a bin, a yield, what a crop
 * is expected to yield, a season, a crop plan,
 * a variety, a lease, a land owner and their property, a block, the farm's own
 * details, a product of the store, an invitation, a member's certificates, a
 * document, an article and a notice to the beekeepers, a payment of rent, a
 * diary entry and the farm's public page. And for Agrent's own staff, on the platform farm alone: an event, a promotion, an advertiser's
 * details and the prices of a day.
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
import { RENT_UNIT_EUR, RENT_UNIT_KG } from '@/lib/agro/rent-units';
import { BULGARIA_REGION_NAME_OPTIONS } from '@/lib/geo/bulgaria-regions';
import { OVERRIDE_COMMODITIES } from '@/lib/market/price-override-denominations';

export const PAGE_FORMS = [
    'machine',
    'service',
    'contract',
    'delivery',
    'bin',
    'yield',
    'expected_yield',
    'season',
    'crop_plan',
    'variety',
    'lease',
    'land_owner',
    'land_property',
    'block',
    'farm_details',
    'product',
    'member_invite',
    'member_certificates',
    'evidence',
    'article',
    'epord',
    'rent_payment',
    'diary_entry',
    'public_page',
    'agri_event',
    'promotion',
    'company',
    'day_prices',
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
    /** Only an owner or an administrator of the farm has this form. */
    readonly adminOnly?: true;
    /** Only Agrent's own staff have it, on the platform farm. No other farm is told of it. */
    readonly staffOnly?: true;
    /** The switch its page is behind. Off for this person, the page does not exist. */
    readonly flag?: 'social.public-profile';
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
export const LEASE_KINDS = ['ARENDA', 'NAEM'] as const;
/** Rent is in euro or in grain. Leva are of the past and are never converted. */
export const RENT_UNITS = [RENT_UNIT_EUR, RENT_UNIT_KG] as const;
export const PRODUCT_CATEGORIES = [
    'SEED',
    'PESTICIDE',
    'FERTILIZER',
    'AMENDMENT',
    'FUEL',
    'HARVESTED_PRODUCE',
    'OTHER',
] as const;

/**
 * What somebody can be invited as. Never the owner: handing the farm over is
 * not something to have filled in from a sentence.
 */
export const MEMBER_ROLES = ['ADMIN', 'EDITOR', 'AUDITOR', 'READER', 'MECHANISATOR'] as const;
export const ENTRY_STATUSES = ['PLANNED', 'DONE'] as const;
/** The oblasts by their Bulgarian names, which is how a public page keeps them. */
export const OBLASTS: readonly string[] = BULGARIA_REGION_NAME_OPTIONS.map((oblast) => oblast.value);
export const EVENT_KINDS = ['fair', 'training', 'webinar', 'subsidy-deadline'] as const;
export const PROMOTION_KINDS = ['culture', 'fertilizer', 'seeds', 'products', 'service'] as const;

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
    expected_yield: {
        add: 'grain.expected-yield',
        page: '/grain/calculator',
        fields: { commodity: TEXT, kgPerDca: 'number' },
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
    lease: {
        add: 'rent.lease-add',
        edit: 'rent.lease-edit',
        page: '/rent',
        fields: {
            chosenParcel: 'record',
            lessorName: TEXT,
            lessorEik: TEXT,
            kind: LEASE_KINDS,
            rentAmount: 'number',
            rentUnit: RENT_UNITS,
            startDate: 'day',
            endDate: 'day',
            documentRef: TEXT,
            notes: TEXT,
        },
    },
    land_owner: {
        add: 'rent.owner-add',
        edit: 'rent.owner-edit',
        page: '/rent/owners',
        fields: { fullName: TEXT, address: TEXT, phone: TEXT, notes: TEXT, deceasedAt: 'day' },
    },
    land_property: {
        add: 'rent.parcel-add',
        page: '/rent/owners',
        fields: {
            cadastralId: TEXT,
            areaDca: 'number',
            locality: TEXT,
            landCategory: TEXT,
            chosenParcel: 'record',
        },
    },
    block: { add: 'map.block-add', page: '/locations', fields: { name: TEXT } },
    farm_details: {
        add: 'farm.details',
        page: '/admin/farm-profile',
        adminOnly: true,
        fields: {
            producerName: TEXT,
            address: TEXT,
            municipality: TEXT,
            settlement: TEXT,
            agricultureDirectorateCity: TEXT,
            registrationPlace: TEXT,
            registrationEkatte: TEXT,
            odbhCity: TEXT,
            // Decares here too. The form keeps hectares.
            sizeDca: 'number',
            grainProduced: TEXT,
        },
    },
    product: {
        add: 'stock.product-add',
        page: '/inventory',
        fields: {
            name: TEXT,
            category: PRODUCT_CATEGORIES,
            chosenUnit: 'record',
            reorderLevel: 'number',
            quarantinePeriodDays: 'number',
            activeIngredient: TEXT,
            pppRegistrationNo: TEXT,
        },
    },
    member_invite: {
        add: 'farm.member-invite',
        page: '/admin/members',
        adminOnly: true,
        fields: { email: TEXT, role: MEMBER_ROLES },
    },
    member_certificates: {
        add: 'farm.member-certificates',
        page: '/admin/members',
        adminOnly: true,
        fields: { chosenMember: 'record', applicatorCertNo: TEXT, agronomistName: TEXT, agronomistCertNo: TEXT },
    },
    // A document starts with its file, so only a saved one can be filled in.
    evidence: {
        add: 'documents.evidence-edit',
        edit: 'documents.evidence-edit',
        page: '/evidence',
        fields: { title: TEXT, content: TEXT, folder: TEXT, retentionUntil: 'day' },
    },
    article: {
        add: 'knowledge.article-write',
        page: '/knowledge',
        fields: { title: TEXT, category: TEXT, summary: TEXT, content: TEXT },
    },
    epord: {
        add: 'diary.epord-add',
        page: '/journal/epord',
        fields: {
            sprayDay: 'day',
            fromHour: 'number',
            toHour: 'number',
            productName: TEXT,
            dosePerDka: 'number',
            doseUnit: TEXT,
        },
    },
    // In the unit the lease itself is in, which the form shows beside the amount.
    rent_payment: {
        add: 'rent.payment-add',
        page: '/rent',
        fields: { chosenLease: 'record', seasonYear: 'number', amountPaid: 'number' },
    },
    // New work goes into the diary as a treatment or an activity, which have
    // forms of their own. This one corrects what somebody wrote by hand.
    diary_entry: {
        add: 'diary.entry-edit',
        edit: 'diary.entry-edit',
        page: '/journal',
        editPage: '/journal/{record}',
        fields: { title: TEXT, status: ENTRY_STATUSES, occurredOn: 'day', notes: TEXT, costAmount: 'number' },
    },
    // The words of the page. Its address, the consent and publishing are the person's own steps.
    public_page: {
        add: 'farm.public-page',
        page: '/admin/public-profile',
        adminOnly: true,
        flag: 'social.public-profile',
        fields: { displayName: TEXT, tagline: TEXT, about: TEXT, oblast: OBLASTS, crops: TEXT },
    },
    agri_event: {
        add: 'platform.event-write',
        edit: 'platform.event-write',
        page: '/admin/agri-events',
        adminOnly: true,
        staffOnly: true,
        fields: {
            title: TEXT,
            category: EVENT_KINDS,
            startDate: 'day',
            // Bulgarian wall clock, «09:30», as the form has it.
            startTime: TEXT,
            endDate: 'day',
            endTime: TEXT,
            place: TEXT,
            url: TEXT,
            description: TEXT,
        },
    },
    promotion: {
        add: 'platform.promotion-write',
        edit: 'platform.promotion-write',
        page: '/admin/promotions',
        adminOnly: true,
        staffOnly: true,
        fields: {
            companyName: TEXT,
            title: TEXT,
            category: PROMOTION_KINDS,
            body: TEXT,
            ctaUrl: TEXT,
            validFrom: 'day',
            validTo: 'day',
        },
    },
    // A new advertiser comes with their first promotion, so only a saved one can be filled in.
    company: {
        add: 'platform.company-edit',
        edit: 'platform.company-edit',
        page: '/admin/companies',
        adminOnly: true,
        staffOnly: true,
        fields: {
            name: TEXT,
            eik: TEXT,
            websiteUrl: TEXT,
            contactName: TEXT,
            contactEmail: TEXT,
            contactPhone: TEXT,
            notes: TEXT,
        },
    },
    // One field for each commodity, under its own name. The unit is the form's.
    day_prices: {
        add: 'platform.prices',
        page: '/admin/market-prices',
        adminOnly: true,
        staffOnly: true,
        fields: {
            priceDay: 'day',
            ...Object.fromEntries(OVERRIDE_COMMODITIES.map((commodity) => [commodity, 'number'] as const)),
        },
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
