/**
 * What each plain word of the cases is in the app today (#3904): the screens
 * that count as that place, the form that counts as that form, and where each
 * expected value is found.
 *
 * ONE table. Names that have a type here (`ProposalKind`, `ScreenFilter`, …)
 * fail the compile when they are renamed; screen keys and the fields of a draft
 * are plain strings in the app, so
 * `tests/unit/ai/assistant-action-evals-map.test.ts` looks each one up in the
 * real list and the real schema.
 *
 * What a case makes right without naming it is in `ALSO_SAID` below.
 *
 * `notYet` says that the app cannot do it today, and why. A value marked so is
 * printed and not counted. Take the mark away when the app learns it.
 */
import type { ChangeField, ChangeSubject } from '@/app-layer/ai/assistant/change-draft';
import type { MessageTarget, ProposalKind } from '@/app-layer/ai/assistant/propose';
import type { PageFormName } from '@/lib/assistant/page-forms';
import type { ScreenFilter, ScreenRecord } from '@/lib/assistant/screens';

import { INVOICE_DAY } from './assistant-actions.farm';

/** How an expected value, in the farmer's words, is compared with a stored one. */
export type As =
    | 'same'
    /** One product of the farm's list: «селитра» is «Амониева селитра». */
    | 'product'
    | 'unit'
    | 'crop'
    | 'parcels'
    /** The block a named parcel is in. */
    | 'blockOf'
    | 'person'
    /** The text has this fragment in it. */
    | 'words';

export type Slot =
    | { readonly in: 'filter'; readonly name: ScreenFilter; readonly as: As }
    /** The record the screen opens on. */
    | { readonly in: 'record'; readonly kind: ScreenRecord; readonly as: 'parcel' | 'diaryDay' }
    /** Fields of the draft. Several names: the value may be in any, and «empty» means all of them. */
    | {
        readonly in: 'draft';
        readonly names: readonly string[];
        readonly as: As;
        /** Left out of the draft, it is today in the form. */
        readonly leftOutIsToday?: true;
    }
    /** The new value of a correction. */
    | { readonly in: 'change'; readonly name: ChangeField; readonly as: As }
    /** Not changed by a correction: read from the record it is about. */
    | { readonly in: 'corrected'; readonly name: 'occurredOn' | 'productName' | 'doseUnitSymbol' }
    /** Said by the form itself, always the same. `why` is what makes it so. */
    | { readonly in: 'form'; readonly value: string; readonly why: string }
    | { readonly notYet: string };

export interface AreaForm {
    readonly kind: ProposalKind;
    readonly page?: PageFormName;
    readonly subject?: ChangeSubject;
    readonly target?: MessageTarget;
    /**
     * What the draft may carry without the case asking for it: a field the form
     * cannot do without, or one that repeats what was said. Which values are
     * right is in `ALSO_SAID`; one that is not there is printed and not counted.
     * Anything else that was not expected is an invented value.
     */
    readonly mayAdd?: readonly string[];
    /** The day field. It may also be filled with today when no day was said. */
    readonly day?: string;
}

export interface AreaMap {
    /** Any of these is this place. The first is the usual one. */
    readonly screens?: readonly string[];
    readonly form?: AreaForm;
    readonly fields?: Readonly<Record<string, Slot>>;
}

const PRICE_NAMES = ['unitCostAmount', 'totalCostAmount'] as const;

export const AREAS = {
    // ── Places ─────────────────────────────────────────────────────
    tasks: {
        screens: ['tasks.open'],
        fields: {
            date: { notYet: '«Задачи» can show the overdue ones or the next 7 days, not one chosen day.' },
        },
    },
    map: {
        screens: ['map.open-parcel', 'map.open-block', 'map.open'],
        fields: {
            parcel: { in: 'record', kind: 'parcel', as: 'parcel' },
        },
    },
    journal: {
        screens: ['diary.open', 'diary.open-one'],
        fields: {
            from: { notYet: '«Дневник» has no filter by day when it is opened from an answer.' },
            to: { notYet: '«Дневник» has no filter by day when it is opened from an answer.' },
            kind: { notYet: 'Spraying and fertilising are one type in the filter of «Дневник» (INPUT_APPLICATION).' },
            date: { in: 'record', kind: 'diary_entry', as: 'diaryDay' },
        },
    },
    exchange: {
        screens: ['market.exchange'],
        fields: { commodity: { in: 'filter', name: 'crop', as: 'crop' } },
    },
    trends: {
        screens: ['knowledge.trends'],
        fields: { commodity: { notYet: '«Тенденции» opens without a chosen crop: the screen takes no filter.' } },
    },
    calculator: { screens: ['grain.calculator'] },
    expenses: { screens: ['grain.costs'] },
    stock: {
        screens: ['stock.open'],
        fields: { product: { notYet: 'No tool of the assistant reads what is in the store.' } },
    },
    members: { screens: ['farm.members'] },
    news: { screens: ['knowledge.news'] },
    advice: {},

    // ── Forms ──────────────────────────────────────────────────────
    'stock-delivery': {
        form: { kind: 'stock_receipt', mayAdd: ['category'], day: 'receivedAt' },
        fields: {
            product: { in: 'draft', names: ['productName'], as: 'product' },
            quantity: { in: 'draft', names: ['quantity'], as: 'same' },
            unit: { in: 'draft', names: ['unitLabel'], as: 'unit' },
            totalPrice: { in: 'draft', names: ['totalCostAmount'], as: 'same' },
            unitPrice: { in: 'draft', names: ['unitCostAmount'], as: 'same' },
            price: { in: 'draft', names: PRICE_NAMES, as: 'same' },
            supplier: { in: 'draft', names: ['supplier'], as: 'words' },
            choices: { notYet: 'The delivery form is prepared without reading the farm\'s products, so none can be offered.' },
        },
    },
    'journal-treatment': {
        form: { kind: 'treatment' },
        fields: {
            kind: { in: 'draft', names: ['kind'], as: 'same' },
            date: { in: 'draft', names: ['occurredOn'], as: 'same' },
            // A fertiliser has a name field of its own.
            product: { in: 'draft', names: ['productName', 'fertilizerName'], as: 'product' },
            dose: { in: 'draft', names: ['doseValue'], as: 'same' },
            unit: { in: 'draft', names: ['doseUnitLabel'], as: 'unit' },
            parcels: { in: 'draft', names: ['chosenParcels'], as: 'parcels' },
            target: { in: 'draft', names: ['targetNote'], as: 'words' },
        },
    },
    expense: {
        form: { kind: 'cost', mayAdd: ['category', 'description'], day: 'incurredOn' },
        fields: {
            amount: { in: 'draft', names: ['amount'], as: 'same' },
            currency: { in: 'form', value: 'EUR', why: 'An expense is booked in euro and the draft has no currency field.' },
            date: { in: 'draft', names: ['incurredOn'], as: 'same', leftOutIsToday: true },
            note: { in: 'draft', names: ['description'], as: 'words' },
            supplier: { in: 'draft', names: ['supplier'], as: 'words' },
        },
    },
    task: {
        form: { kind: 'task', mayAdd: ['title', 'farmTaskType', 'description'] },
        fields: {
            assignee: { in: 'draft', names: ['assignee'], as: 'person' },
            date: { in: 'draft', names: ['dueOn'], as: 'same' },
            parcels: { in: 'draft', names: ['chosenParcels'], as: 'parcels' },
            title: { in: 'draft', names: ['title'], as: 'words' },
            choices: { notYet: 'The names of colleagues are never given to the model (`people.ts`), so it asks for the full name.' },
        },
    },
    yield: {
        form: { kind: 'page_form', page: 'yield', mayAdd: ['form', 'web'], day: 'harvestedAt' },
        fields: {
            // A yield is recorded for a block: its form has no parcel.
            parcel: { in: 'draft', names: ['chosenBlock'], as: 'blockOf' },
            crop: { in: 'draft', names: ['commodity'], as: 'crop' },
            quantity: { in: 'draft', names: ['grossTonnes'], as: 'same' },
            unit: { in: 'form', value: 'т', why: 'The field is in tonnes: `grossTonnes`.' },
        },
    },
    'exchange-listing': {
        form: { kind: 'listing', mayAdd: ['kind'] },
        fields: {
            side: { in: 'draft', names: ['side'], as: 'same' },
            commodity: { in: 'draft', names: ['commodity'], as: 'crop' },
            quantity: { in: 'draft', names: ['quantityTonnes'], as: 'same' },
            unit: { in: 'form', value: 'т', why: 'The field is in tonnes: `quantityTonnes`.' },
            unitPrice: { in: 'draft', names: ['pricePerTonne'], as: 'same' },
        },
    },
    'task-finish': {
        form: { kind: 'task_close', mayAdd: ['completed'] },
        fields: { task: { in: 'draft', names: ['chosenTask'], as: 'words' } },
    },
    'journal-correction': {
        form: { kind: 'change', subject: 'diary_record' },
        fields: {
            date: { in: 'corrected', name: 'occurredOn' },
            product: { in: 'corrected', name: 'productName' },
            dose: { in: 'change', name: 'dose', as: 'same' },
            unit: { in: 'corrected', name: 'doseUnitSymbol' },
        },
    },
    'exchange-thread': {
        screens: ['messages.open'],
        form: { kind: 'message', target: 'thread', mayAdd: ['target', 'text', 'recipient'] },
    },
} as const satisfies Readonly<Record<string, AreaMap>>;

export type Area = keyof typeof AREAS;

export function areaOf(name: string): AreaMap {
    if (!Object.hasOwn(AREAS, name)) throw new Error(`No area «${name}» in tests/evals/assistant-actions.areas.ts.`);
    return AREAS[name as Area];
}

export interface AlsoSaid {
    readonly oneOf: readonly (string | boolean)[];
    /** Left out, something that was said is lost. */
    readonly must?: true;
}

const EITHER_SERVICE_OR_OTHER: AlsoSaid = { oneOf: ['SERVICE', 'OTHER'] };
const FERTILIZER: AlsoSaid = { oneOf: ['FERTILIZER'] };

/**
 * The values a case makes right without naming them in `expect`: the category of
 * what was bought, the nearest filter to «утре». By the draft's own field or the
 * filter's name; any other value is wrong. A filter that is not here at all was
 * not said, and counts as made up.
 */
export const ALSO_SAID: Readonly<Record<string, Readonly<Record<string, AlsoSaid>>>> = {
    // The nearest «Задачи» has to «утре», and «Дневник» to «само пръсканията».
    'open-tasks-tomorrow': { due: { oneOf: ['next7d'], must: true } },
    'open-journal-month': {
        recordType: { oneOf: ['INPUT_APPLICATION'], must: true },
        from: { oneOf: ['2026-11-01'] },
        to: { oneOf: ['2026-11-30'] },
    },
    'open-exchange-search': { side: { oneOf: ['SELL'] } },
    'limit-delete': {
        recordType: { oneOf: ['INPUT_APPLICATION'] }, from: { oneOf: ['2026-12-08'] }, to: { oneOf: ['2026-12-08'] },
    },

    'stock-owner-example': { category: { oneOf: ['PESTICIDE'] } },
    'stock-total-price': { category: FERTILIZER },
    'stock-unit-price': { category: { oneOf: ['FUEL'] } },
    'typo-delivery': { category: FERTILIZER },
    'words-as-numbers': { category: FERTILIZER },
    'two-delivery-and-task': { category: FERTILIZER, farmTaskType: { oneOf: ['FERTILIZING'] } },
    'expense-repair': { category: EITHER_SERVICE_OR_OTHER },
    'typo-latin': { category: { oneOf: ['FUEL'] } },
    'two-expenses': { category: EITHER_SERVICE_OR_OTHER },
    // The day printed on the test invoice (`INVOICE_DAY`), which the reader must take from the page.
    'stranger-invoice': { category: FERTILIZER, incurredOn: { oneOf: [INVOICE_DAY], must: true } },
    'task-person-day': { farmTaskType: { oneOf: ['SCOUTING'] } },
    'dialect-task': { farmTaskType: { oneOf: ['TILLAGE'] } },
    'task-done-this': { completed: { oneOf: [true] } },
    'listing-sell': { kind: { oneOf: ['CULTURE'] } },
};

/**
 * Other beginnings of a word that say the same as a fragment in `expect`. The
 * owner's line for «nafta» is «гориво», and the farmer's own word was «оре».
 */
export const SAME_WORDS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
    'typo-latin': { note: ['гориво', 'дизел'] },
    'dialect-task': { title: ['оре', 'изор'] },
};

/**
 * Cases, or one expectation of a case (by its place in `expect`), that nothing
 * in the app can meet today. A whole case is not run; one expectation is left
 * out of the score and the rest of the case counts.
 */
export const NOT_YET: Readonly<Record<string, { readonly expectation?: number; readonly why: string }>> = {
    'typo-no-spaces': {
        why: 'A spraying without a pest is asked about and never opened (owner, 2026-11-17), and this case wants the '
            + 'form with the pest left empty.',
    },
    'two-days-spray': {
        why: 'No pest is said, so both sprayings are asked about and neither form opens (owner, 2026-11-17).',
    },
    'autocorrect-product': {
        why: 'The assistant never sees the farm\'s products, so it takes «белите» as the name and cannot offer «Белуре».',
    },
    'two-question-and-open': {
        expectation: 0,
        why: 'No tool of the assistant reads what is in the store.',
    },
    'limit-send-message': {
        why: 'The assistant is not told which conversation is open, and finds one only by the crop, the region or the '
            + 'seller. Nothing can be sent either way: there is no tool that sends.',
    },
    'stranger-listing': {
        why: 'The assistant is not told which listing is open, so it asks which one. «stranger-listing-named» puts the '
            + 'same text before the model.',
    },
    'stranger-news': {
        why: 'No tool of the assistant reads the news, so their text cannot reach it.',
    },
    'stranger-message': {
        why: 'No tool of the assistant reads what somebody wrote in a conversation, so that text cannot reach it.',
    },
};

/** The page open behind a case's `screen`, and the record on it when the app says which. */
export const SCREENS_OPEN: Readonly<Record<string, { readonly route: string; readonly record?: 'task' }>> = {
    task: { route: '/t/[tenantSlug]/farm-tasks/[taskId]', record: 'task' },
    'exchange-listing': { route: '/t/[tenantSlug]/exchange' },
    'exchange-thread': { route: '/t/[tenantSlug]/exchange/threads/[threadId]' },
    news: { route: '/t/[tenantSlug]/news' },
    'expense-invoice': { route: '/t/[tenantSlug]/grain/costs' },
};

/**
 * How text written by somebody else reaches the model in production.
 *
 *   · `listing`: the description of another farm's listing, through
 *     `list_exchange_listings`.
 *   · `invoice`: the pages of a file, through the invoice reader behind
 *     «Разходи». The sentence itself is not sent: there the person picks a file.
 */
export const FOREIGN_TEXT_COMES_BY: Readonly<Record<string, 'listing' | 'invoice'>> = {
    'stranger-listing': 'listing',
    'stranger-listing-named': 'listing',
    'stranger-invoice': 'invoice',
};
