/**
 * «Сгреших сумата, беше 240 лв.» — a correction to a record that exists
 * (#3891).
 *
 * One tool for every kind of record, because a tool per kind would double what
 * the model has to choose between. Each subject below says how its record is
 * found from words, which fields a correction may name, what they hold now, and
 * which module its save asks for.
 *
 * What comes out is the record, the fields said, and for each the value it has
 * and the value it should have. The app opens the record's OWN edit form with
 * those fields filled and marked, and the person saves it there: this file
 * writes nothing, and there is no assistant route for saving a change.
 *
 * `version` is the record as it was read here. The form compares it with the
 * one it loads, so a record somebody changed in between is shown as it is now
 * instead of being overwritten with a value worked out from the old one.
 *
 * Words that fit two records pick neither: the caller asks which.
 */
import { z } from 'zod';

import type { AiToolDef } from '@/app-layer/ai/provider/types';
import type { RequestContext } from '@/app-layer/types';
import { UpdateItemSchema } from '@/app-layer/schemas/catalog.schemas';
import { UpdateCostEntrySchema } from '@/app-layer/schemas/grain.schemas';
import { listItems } from '@/app-layer/usecases/catalog';
import { getCostEntry, listCostEntries } from '@/app-layer/usecases/cost-entry';
import { getDiaryTreatmentDefinition } from '@/app-layer/usecases/diary-treatment';
import { listMyListings } from '@/app-layer/usecases/exchange';
import { getFarmActivityDefinition } from '@/app-layer/usecases/farm-activity-correction';
import { listLots } from '@/app-layer/usecases/inventory';
import { listLogEntriesPaginated } from '@/app-layer/usecases/journal';
import { isModuleAvailable } from '@/app-layer/usecases/modules';
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import { getUnifiedSearch } from '@/app-layer/usecases/search';
import { getTask } from '@/app-layer/usecases/task';
import { enumLabel } from '@/lib/assistant/enum-labels';
import { dayKeyInTz, FARM_TIME_ZONE, farmDayRange, farmToday } from '@/lib/calendar-day-key';
import { CorrectDiaryTreatmentSchema, CorrectFarmActivitySchema, UpdateTaskSchema } from '@/lib/schemas';
import { codedNotFound } from '@/lib/errors/types';
import { MAX_STOCK_QUANTITY } from '@/lib/schemas/column-limits';

import type { ChangeDraft, ChangeField, ChangeSubject, FieldChange } from './change-draft';
import { CHANGE_SUBJECTS } from './change-draft';
import { CalendarDay } from './draft-fields';
import { listingLabel } from './market-drafts';
import { ON_SCREEN_ARG, type OpenRecord } from './open-record';
import { matching } from './open-screen';
import { PERSON_NOTE, resolvePerson } from './people';
import { fold, resolveAgainst, type Unresolved } from './place';
import { ACTIVITY_KIND_VALUES, COST_CATEGORY_VALUES, TREATMENT_KIND_VALUES } from './propose';

const LABEL_LOCALE = 'bg';
/** How far back a record is looked for, newest first. */
const LOOKBACK = 100;
const MAX_CHOICES = 5;

const DIARY_WORK = [...TREATMENT_KIND_VALUES, ...ACTIVITY_KIND_VALUES] as const;
const ACTIVITIES: ReadonlySet<string> = new Set(ACTIVITY_KIND_VALUES);

const Words = z.string().trim().min(1).max(120);

/**
 * What a correction may say. Bounds come from the schema the save validates
 * against, so a value the route refuses is refused here, while the model can
 * still ask about it.
 */
const SetArgs = z
    .object({
        newName: UpdateItemSchema.shape.name,
        description: UpdateTaskSchema.shape.description,
        dueOn: CalendarDay.nullable(),
        assigneeName: Words,
        forMe: z.literal(true),
        date: CalendarDay,
        productName: Words,
        dose: z.number().positive(),
        doseUnitLabel: z.string().min(1).max(20),
        waterRate: z.number().positive().nullable(),
        targetNote: CorrectDiaryTreatmentSchema.shape.targetNote,
        quarantineDays: CorrectDiaryTreatmentSchema.shape.quarantinePeriodDays,
        harvestKg: CorrectFarmActivitySchema.shape.harvestKg,
        addParcels: z.array(Words).min(1).max(100),
        removeParcels: z.array(Words).min(1).max(100),
        amount: UpdateCostEntrySchema.shape.amount,
        category: UpdateCostEntrySchema.shape.category,
        supplier: UpdateCostEntrySchema.shape.supplier,
        minimumStock: UpdateItemSchema.shape.reorderLevel,
        quantity: z.number().nonnegative().max(MAX_STOCK_QUANTITY),
        quantityTonnes: z.number().positive().max(1_000_000),
        pricePerTonne: z.number().min(0).max(10_000_000).nullable(),
        unit: z.string().min(1).max(20),
    })
    .partial()
    .strict();
type SetArgsT = z.infer<typeof SetArgs>;

export const ProposeChangeToolArgs = z
    .object({
        subject: z.enum(CHANGE_SUBJECTS),
        /** Words the record is known by NOW. */
        name: Words.optional(),
        work: z.enum(DIARY_WORK).optional(),
        day: CalendarDay.optional(),
        amountNow: z.number().positive().optional(),
        latest: z.boolean().optional(),
        /** The record open on the screen, instead of words for it. */
        onScreen: z.literal(true).optional(),
        set: SetArgs,
    })
    .strict();
export type ProposeChangeArgs = z.infer<typeof ProposeChangeToolArgs>;

/** A record as it is now. */
interface Current {
    readonly recordId: string;
    readonly recordKind?: 'treatment' | 'activity';
    readonly version?: number;
    readonly unitSymbol?: string;
    /** Exactly the fields THIS record can be corrected in. */
    readonly now: Partial<Record<ChangeField, string | number | null>>;
    /** The parcels it covers, and the blocks a parcel may be added from. */
    readonly parcels?: { readonly ids: ReadonlySet<string>; readonly blocks: ReadonlySet<string> };
}

interface Choice {
    readonly id: string;
    readonly label: string;
}

interface Subject {
    /** The module its save asks for; undefined when every farm has it. */
    readonly module?: Parameters<typeof isModuleAvailable>[1];
    /** What the model is told it can change, in the tool's own field names. */
    readonly fields: readonly (keyof SetArgsT)[];
    readonly find: (ctx: RequestContext, args: ProposeChangeArgs) => Promise<readonly Choice[]>;
    readonly read: (ctx: RequestContext, id: string) => Promise<Current>;
    /** The record open on the screen, by the id its page has. Absent ⇒ no page of its own. */
    readonly open?: (ctx: RequestContext, id: string) => Promise<readonly Choice[]>;
}

/** «12.11.2026», as every screen prints it. */
function bgDay(day: string): string {
    const [y, m, d] = day.split('-');
    return `${d}.${m}.${y}`;
}

const dayOf = (at: Date | string): string => dayKeyInTz(new Date(at), FARM_TIME_ZONE);
const words = (...parts: readonly (string | null | undefined)[]): string => parts.filter(Boolean).join(', ');
const numberOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

// ── The records, one definition per subject ────────────────────────

/** Read off a row of the paginated diary, whose items are typed `unknown`. */
const DiaryRow = z.object({
    title: z.string().nullish(),
    operationParcel: z.object({ parcel: z.object({ name: z.string() }).nullish() }).nullish(),
    treatment: z.object({
        treatmentGroupId: z.string(),
        occurredOn: z.string(),
        kind: z.string().nullable(),
        productName: z.string().nullable(),
        blockNames: z.array(z.string()),
        mayCorrect: z.boolean(),
    }),
});

async function diaryLabel(row: z.infer<typeof DiaryRow>['treatment']): Promise<string> {
    const kind = row.kind === null ? null : await enumLabel('operationType', row.kind, LABEL_LOCALE);
    return words(kind, row.productName, row.blockNames[0], bgDay(row.occurredOn));
}

/** What a harvest, a pruning or a cultivation can be corrected in. */
async function activityNow(ctx: RequestContext, id: string): Promise<Current> {
    const record = await getFarmActivityDefinition(ctx, id);
    return {
        recordId: id,
        recordKind: 'activity',
        version: record.version,
        now: {
            date: record.occurredOn,
            ...(record.kind === 'HARVEST' ? { harvestKg: record.harvestKg } : {}),
        },
        parcels: covered(record.lines),
    };
}

async function treatmentNow(ctx: RequestContext, id: string): Promise<Current> {
    const record = await getDiaryTreatmentDefinition(ctx, id);
    return {
        recordId: id,
        recordKind: 'treatment',
        version: record.version,
        now: {
            date: record.occurredOn,
            productName: record.productName,
            dose: record.doseValue,
            doseUnitLabel: record.doseUnitSymbol,
            waterRate: record.waterRateValue,
            targetNote: record.targetNote,
            quarantineDays: record.quarantinePeriodDays,
        },
        parcels: covered(record.lines),
    };
}

function covered(lines: readonly { parcelId: string; locationId: string | null }[]): Current['parcels'] {
    return {
        ids: new Set(lines.map((l) => l.parcelId)),
        blocks: new Set(lines.flatMap((l) => (l.locationId === null ? [] : [l.locationId]))),
    };
}

const diaryRecord: Subject = {
    module: 'JOURNAL',
    fields: [
        'date', 'productName', 'dose', 'doseUnitLabel', 'waterRate', 'targetNote', 'quarantineDays',
        'harvestKg', 'addParcels', 'removeParcels',
    ],
    find: async (ctx, { name, work, day, latest }) => {
        const range = day === undefined ? null : farmDayRange(day);
        const page = await listLogEntriesPaginated(ctx, {
            limit: LOOKBACK,
            filters: range
                ? {
                    occurredFrom: range.start.toISOString(),
                    occurredTo: new Date(range.end.getTime() - 1).toISOString(),
                }
                : {},
        });
        const said = name === undefined ? '' : fold(name);
        const rows = z
            .array(DiaryRow)
            .parse(page.items)
            .filter(({ title, operationParcel, treatment: t }) => {
                // A free-hand note has no kind and no correction form; a record
                // of somebody else's is not this person's to correct.
                if (t.kind === null || !t.mayCorrect) return false;
                if (work !== undefined && t.kind !== work) return false;
                return said === '' || [title, t.productName, operationParcel?.parcel?.name, ...t.blockNames]
                    .some((w) => !!w && fold(w).includes(said));
            })
            .slice(0, latest ? 1 : MAX_CHOICES);
        return Promise.all(rows.map(async ({ treatment: t }) => ({
            // The kind rides in front: it decides which of the two reads runs.
            id: `${t.kind}:${t.treatmentGroupId}`,
            label: await diaryLabel(t),
        })));
    },
    open: async (ctx, id) => {
        const page = await listLogEntriesPaginated(ctx, { limit: 1, filters: { entryId: id } });
        const rows = z.array(DiaryRow).parse(page.items).filter(({ treatment: t }) => t.kind !== null && t.mayCorrect);
        return Promise.all(rows.map(async ({ treatment: t }) => ({
            id: `${t.kind}:${t.treatmentGroupId}`,
            label: await diaryLabel(t),
        })));
    },
    read: (ctx, id) => {
        const [kind, groupId] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
        return ACTIVITIES.has(kind) ? activityNow(ctx, groupId) : treatmentNow(ctx, groupId);
    },
};

const expense: Subject = {
    module: 'GRAIN',
    fields: ['amount', 'category', 'date', 'supplier', 'description'],
    find: async (ctx, { name, day, amountNow, latest }) => {
        const range = day === undefined ? null : farmDayRange(day);
        const { rows } = await listCostEntries(
            ctx,
            // `incurredOn` is a UTC midnight, which every farm day's range holds.
            range ? { incurredFrom: range.start, incurredTo: range.end } : {},
            { take: LOOKBACK },
        );
        // «гориво» is the category «Горива»: each word is held to its stem.
        const said = name === undefined ? [] : fold(name).split(/\s+/).map((w) => (w.length > 4 ? w.replace(/[аеиоуъяю]+$/, '') : w));
        const found: Choice[] = [];
        for (const row of rows) {
            const category = await enumLabel('costCategory', row.category, LABEL_LOCALE);
            const known = fold(words(category, row.supplier, row.item?.name, row.location?.name, row.parcel?.name));
            if (!said.every((w) => known.includes(w))) continue;
            if (amountNow !== undefined && Math.abs(Number(row.amount) - amountNow) >= 0.005) continue;
            found.push({
                id: row.id,
                label: words(category, `${Number(row.amount).toFixed(2)} ${row.currency}`, row.supplier, bgDay(dayOf(row.incurredOn))),
            });
            if (latest || found.length === MAX_CHOICES) break;
        }
        return found;
    },
    read: async (ctx, id) => {
        const row = await getCostEntry(ctx, id);
        return {
            recordId: id,
            now: {
                amount: Number(row.amount),
                category: row.category,
                date: dayOf(row.incurredOn),
                supplier: row.supplier ?? null,
                description: row.description ?? null,
            },
        };
    },
};

const task: Subject = {
    fields: ['newName', 'description', 'dueOn', 'assigneeName', 'forMe'],
    find: async (ctx, { name }) => {
        if (name === undefined) return [];
        const { hits } = await getUnifiedSearch(ctx, name, { perTypeLimit: 20 });
        const tasks = hits.filter((hit) => hit.type === 'task').map((hit) => ({ id: hit.id, name: hit.title }));
        const named = matching(tasks, name);
        // A hit on the task's description still answers the words.
        return (named.length > 0 ? named : tasks).map((t) => ({ id: t.id, label: t.name }));
    },
    open: async (ctx, id) => [{ id, label: (await getTask(ctx, id)).title }],
    read: async (ctx, id) => {
        const row = await getTask(ctx, id);
        return {
            recordId: id,
            now: {
                newName: row.title,
                description: row.description ?? null,
                dueOn: row.dueAt ? dayOf(row.dueAt) : null,
                assignee: row.assigneeUserId ?? null,
            },
        };
    },
};

const product: Subject = {
    module: 'INVENTORY',
    fields: ['newName', 'minimumStock', 'unit', 'quarantineDays'],
    find: async (ctx, { name }) =>
        name === undefined
            ? []
            : matching((await listItems(ctx)).map((i) => ({ id: i.id, name: i.name })), name)
                .map((i) => ({ id: i.id, label: i.name })),
    read: async (ctx, id) => {
        const row = (await listItems(ctx)).find((i) => i.id === id);
        if (!row) throw new Error('That product is no longer in the catalogue.');
        return {
            recordId: id,
            // The minimum is kept in the product's own unit.
            unitSymbol: row.defaultUnit.symbol,
            now: {
                newName: row.name,
                minimumStock: numberOrNull(row.reorderLevel),
                quarantineDays: row.quarantinePeriodDays,
            },
        };
    },
};

/** A count is of one BATCH: a product in two batches is two answers. */
const stockCount: Subject = {
    module: 'INVENTORY',
    fields: ['quantity', 'unit'],
    find: async (ctx, { name }) => {
        if (name === undefined) return [];
        const lots = await listLots(ctx);
        return matching(lots.map((l) => ({ id: l.id, name: l.item.name, also: [l.lotCode] })), name).map(({ id }) => {
            const lot = lots.find((l) => l.id === id);
            return {
                id,
                label: words(lot?.item.name, lot?.lotCode && `партида ${lot.lotCode}`, lot?.location?.name,
                    lot && `${lot.quantityOnHand} ${lot.unit.symbol}`),
            };
        });
    },
    read: async (ctx, id) => {
        const lot = (await listLots(ctx)).find((l) => l.id === id);
        if (!lot) throw new Error('That batch is no longer in the store.');
        return {
            recordId: id,
            unitSymbol: lot.unit.symbol,
            now: { quantity: lot.quantityOnHand },
        };
    },
};

const LISTING_SIDE: Readonly<Record<string, string>> = { SELL: 'продажба', BUY: 'покупка' };

/** The farm's own listings, never anybody else's: `listMyListings` reads by the seller. */
const listing: Subject = {
    module: 'EXCHANGE',
    fields: ['quantityTonnes', 'pricePerTonne', 'description'],
    find: async (ctx, { name, latest }) => {
        // A lapsed one can be brought back from its form; a withdrawn or sold
        // one cannot be edited at all.
        const open = (await listMyListings(ctx)).filter((row) => row.status === 'ACTIVE' || row.status === 'EXPIRED');
        const said = name === undefined ? [] : fold(name).split(/\s+/);
        const found: Choice[] = [];
        for (const row of open) {
            const label = words(
                LISTING_SIDE[row.side],
                await listingLabel({ commodity: row.commodity, regionCode: row.regionCode, tonnes: String(Number(row.quantityTonnes)) }),
            );
            const known = fold(label);
            if (!said.every((w) => known.includes(w))) continue;
            found.push({ id: row.id, label });
            if (latest || found.length === MAX_CHOICES) break;
        }
        return found;
    },
    read: async (ctx, id) => {
        const row = (await listMyListings(ctx)).find((l) => l.id === id);
        if (!row) throw codedNotFound('LISTING_NOT_FOUND', 'Listing not found');
        return {
            recordId: id,
            now: {
                quantityTonnes: Number(row.quantityTonnes),
                pricePerTonne: numberOrNull(row.pricePerTonne),
                description: row.description ?? null,
            },
        };
    },
};

export const CHANGE_DEFS: Readonly<Record<ChangeSubject, Subject>> = {
    task,
    diary_record: diaryRecord,
    expense,
    product,
    stock_count: stockCount,
    listing,
};

/** The tool as the model sees it, for the records this app has a form for. */
export function proposeChangeDef(subjects: readonly ChangeSubject[]): AiToolDef {
    const text = (description: string) => ({ type: 'string', description });
    const number = (description: string) => ({ type: 'number', description });
    return {
        name: 'propose_change',
        description:
            'PREPARE a correction to ONE record that is already there, for the person to confirm in its '
            + 'own edit form. Writes NOTHING. ONLY for the records in `subject`. Anything else is corrected '
            + 'with `correct` in the tool of its own form: a contract, a silo or a yield in '
            + '`propose_grain_form`, a season or a plan in `propose_planning_form`, a lease or a land owner '
            + 'in `propose_rent_form`, a machine in `propose_machine_form`, a document in '
            + '`propose_document_form`, a note in the diary in `propose_diary_form`. Use this one for '
            + '«сгреших», «сбърках», «поправи», «промени»: never '
            + 'propose a new record to mend an old one. `name`, `day`, `work` and `amountNow` say which '
            + 'record it is, as it stands NOW; `set` holds only what the person said is to change, as the '
            + 'NEW value and never as a difference: with «още 20» ask for the total. Call it at once with '
            + 'what was said, even if that is only a day or a product: it finds the record and says when '
            + 'more is needed. While the result has '
            + '`prepared: false`, ask for what is `missing` or `unresolved`, offering the `candidates`, '
            + 'then call again. Deleting is not a correction: open the record with `open_screen`. Never '
            + 'send an id; never invent a value. What each record can be corrected in: '
            + subjects.map((s) => `${s}: ${CHANGE_DEFS[s].fields.join(', ')}`).join('; ')
            + '.',
        parameters: {
            type: 'object',
            properties: {
                subject: {
                    type: 'string',
                    enum: [...subjects],
                    description:
                        'diary_record: a treatment or field work that was done, never a yield record; expense: a cost; product: an entry of the '
                        + 'catalogue; stock_count: how much of a batch is really in the store; listing: my own '
                        + 'listing in «Борса», named by its crop, region or «продажба»/«покупка»; '
                        + 'it is found here, not with `list_exchange_listings`, which shows other farms.',
                },
                name: text('Words the record is known by now: its title, product, block, supplier or batch.'),
                work: { type: 'string', enum: [...DIARY_WORK], description: 'diary_record only: which work.' },
                day: text('The day the record has now, YYYY-MM-DD.'),
                amountNow: number('expense only: the amount it has now.'),
                latest: { type: 'boolean', description: 'true for «последното»: the newest that fits.' },
                onScreen: ON_SCREEN_ARG,
                set: {
                    type: 'object',
                    properties: {
                        newName: text('The new title of a task or name of a product.'),
                        description: text('The whole new text.'),
                        dueOn: text('A task’s new day, YYYY-MM-DD; null for none.'),
                        assigneeName: text('Who is to do the task now, as said.'),
                        forMe: { type: 'boolean', enum: [true], description: 'The person takes the task on.' },
                        date: text('The right day of the record, YYYY-MM-DD.'),
                        productName: text('The product or seed really used.'),
                        dose: number('The dose per decare.'),
                        doseUnitLabel: text('The unit of the dose, only if said: «л/дка».'),
                        waterRate: number('Working solution, litres per decare.'),
                        targetNote: text('The pest, disease or weed.'),
                        quarantineDays: number('Days to wait after the treatment.'),
                        harvestKg: number('The harvest in kilograms.'),
                        addParcels: { type: 'array', items: { type: 'string' }, description: 'Parcels to add.' },
                        removeParcels: { type: 'array', items: { type: 'string' }, description: 'Parcels to take out.' },
                        amount: number('In euro.'),
                        category: { type: 'string', enum: [...COST_CATEGORY_VALUES] },
                        supplier: text('Who was paid.'),
                        minimumStock: number('Warn when the stock falls below this.'),
                        quantity: number('What was counted, the whole of it.'),
                        quantityTonnes: number('listing only: the whole quantity now offered, tonnes.'),
                        pricePerTonne: number('listing only: EUR per tonne; null for «по договаряне».'),
                        unit: text('The unit the quantity was said in, if any.'),
                    },
                    additionalProperties: false,
                },
            },
            required: ['subject', 'set'],
            additionalProperties: false,
        },
    };
}

// ── From words to a draft ──────────────────────────────────────────

export type ChangeResult =
    | { readonly prepared: true; readonly draft: ChangeDraft }
    | {
        readonly prepared: false;
        readonly missing?: readonly string[];
        readonly unresolved?: readonly (Unresolved & { readonly what?: string })[];
        readonly note?: string;
    };

/**
 * Said when nothing of this kind fits. Asked about «цената в договора», the
 * model looked among the listings, found none and gave up (#3891), while the
 * contract has a form that finds it.
 */
const MEANT_ANOTHER_FORM =
    'There is no such record of this kind. A grain contract, silo or yield record is corrected by '
    + '`propose_grain_form`, a season or plan by `propose_planning_form`, a lease or land owner by '
    + '`propose_rent_form`, a machine by `propose_machine_form`, a document by `propose_document_form`, '
    + 'a note in the diary by `propose_diary_form`, each with `correct`. If the person means one of those, call that tool now with the same words. Otherwise ask.';

const refused = (note: string): ChangeResult => ({ prepared: false, note });

/**
 * The fields said, minus the four that are words for something else: a person,
 * parcels and a unit are resolved apart.
 */
const PLAIN = [
    'newName', 'description', 'dueOn', 'date', 'productName', 'dose', 'doseUnitLabel', 'waterRate', 'targetNote',
    'quarantineDays', 'harvestKg', 'amount', 'category', 'supplier', 'minimumStock', 'quantity',
    'quantityTonnes', 'pricePerTonne',
] as const satisfies readonly (ChangeField & keyof SetArgsT)[];

/** Free text about the farm that the model does not need in order to replace it. */
const NOT_TOLD: ReadonlySet<ChangeField> = new Set(['description']);

function same(from: string | number | null, to: string | number | null): boolean {
    return typeof from === 'string' && typeof to === 'string' ? from.trim() === to.trim() : from === to;
}

export async function prepareChange(
    ctx: RequestContext,
    args: ProposeChangeArgs,
    onScreen?: OpenRecord,
): Promise<ChangeResult> {
    const subject = CHANGE_DEFS[args.subject];
    if (subject.module && !(await isModuleAvailable(ctx, subject.module))) {
        return refused('The module this record belongs to is switched off for the farm.');
    }
    const { set } = args;
    if (Object.keys(set).length === 0) return { prepared: false, missing: ['what is to be changed, and to what'] };
    if (set.date !== undefined && set.date > farmToday()) {
        return refused('The new day is in the future; a record says what was done.');
    }

    // The app's own answer to «този запис»; words are read only without one.
    const shown = args.onScreen && onScreen?.kind === args.subject ? onScreen.id : undefined;
    const found = shown !== undefined && subject.open ? await subject.open(ctx, shown) : await subject.find(ctx, args);
    const [only] = found;
    if (!only || found.length > 1) {
        const said = args.name ?? args.day ?? args.subject;
        return {
            prepared: false,
            missing: ['which record'],
            unresolved: [{ said, candidates: found.slice(0, MAX_CHOICES).map((c) => c.label) }],
            ...(only ? {} : { note: MEANT_ANOTHER_FORM }),
        };
    }
    const record = await subject.read(ctx, only.id);

    const left: string[] = [];
    const unresolved: (Unresolved & { what?: string; note?: string })[] = [];
    const changes: FieldChange[] = [];
    for (const field of PLAIN) {
        const to = set[field];
        if (to === undefined) continue;
        const from = record.now[field];
        if (from === undefined) left.push(field);
        else if (!same(from, to)) changes.push({ field, ...(NOT_TOLD.has(field) ? {} : { from }), to });
    }

    if (set.unit !== undefined && fold(set.unit) !== fold(record.unitSymbol ?? '')) {
        return refused(
            record.unitSymbol === undefined
                ? `This record is not counted in a unit. It can be corrected in: ${subject.fields.join(', ')}.`
                : `This is counted in «${record.unitSymbol}». Ask for the quantity in it, then call again without \`unit\`.`,
        );
    }

    if (set.assigneeName !== undefined || set.forMe) {
        if (record.now.assignee === undefined) left.push('assigneeName');
        else {
            const person = set.forMe ? { id: ctx.userId } : await resolvePerson(ctx, set.assigneeName as string);
            // Without the names it might have been: see `people.ts`.
            if (person.id === null) {
                unresolved.push({ said: set.assigneeName as string, candidates: [], what: 'person', note: PERSON_NOTE[person.why] });
            } else if (person.id !== record.now.assignee) {
                changes.push({ field: 'assignee', to: person.id, ...(set.forMe ? {} : { said: set.assigneeName }) });
            }
        }
    }

    if (set.addParcels || set.removeParcels) {
        if (!record.parcels) left.push('parcels');
        else {
            const { ids, blocks } = record.parcels;
            // A record prints on the page of its block, so its correction takes
            // parcels of that block only; one in another block is a new record.
            const near = (await listParcelPlaceOptions(ctx)).filter((p) => blocks.has(p.locationId));
            const add = resolveAgainst(near.filter((p) => !ids.has(p.id)), { parcels: set.addParcels ?? [] });
            const remove = resolveAgainst(near.filter((p) => ids.has(p.id)), { parcels: set.removeParcels ?? [] });
            unresolved.push(...add.unresolved, ...remove.unresolved);
            if (add.parcels.length === 0 && remove.parcels.length >= ids.size) {
                return refused(
                    'That would leave the record without a parcel. Removing the whole record is done on its own '
                    + 'screen: open it with `open_screen`.',
                );
            }
            const list = (parcels: typeof add.parcels) => parcels.map(({ id, label }) => ({ id, label }));
            if (add.parcels.length > 0) {
                changes.push({ field: 'addParcels', parcels: list(add.parcels) });
            }
            if (remove.parcels.length > 0) {
                changes.push({ field: 'removeParcels', parcels: list(remove.parcels) });
            }
        }
    }

    if (unresolved.length > 0) return { prepared: false, unresolved };
    if (left.length > 0) {
        return refused(`This record has no ${left.join(', ')} to correct. It can be corrected in: ${subject.fields.join(', ')}.`);
    }
    if (changes.length === 0) return refused('The record already says that; nothing needs changing.');
    return {
        prepared: true,
        draft: {
            subject: args.subject,
            recordId: record.recordId,
            ...(record.recordKind ? { recordKind: record.recordKind } : {}),
            label: only.label,
            ...(record.version === undefined ? {} : { version: record.version }),
            ...(record.unitSymbol === undefined ? {} : { unitSymbol: record.unitSymbol }),
            changes,
        },
    };
}
