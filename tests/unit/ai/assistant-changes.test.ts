/**
 * «Сгреших, беше 50 литра» (#3891): a correction of a record that is already
 * there, from the words to the draft its edit form opens with.
 *
 * What is held: one record is found or none is, a value the record cannot
 * hold is refused, and the save is only ever offered a field its body has.
 */
const mocks = {
    listItems: jest.fn<Promise<unknown>, unknown[]>(),
    listCostEntries: jest.fn<Promise<unknown>, unknown[]>(),
    getCostEntry: jest.fn<Promise<unknown>, unknown[]>(),
    getDiaryTreatmentDefinition: jest.fn<Promise<unknown>, unknown[]>(),
    getFarmActivityDefinition: jest.fn<Promise<unknown>, unknown[]>(),
    listLots: jest.fn<Promise<unknown>, unknown[]>(),
    listMyListings: jest.fn<Promise<unknown>, unknown[]>(),
    listLogEntriesPaginated: jest.fn<Promise<unknown>, unknown[]>(),
    isModuleAvailable: jest.fn<Promise<boolean>, unknown[]>(),
    listParcelPlaceOptions: jest.fn<Promise<unknown>, unknown[]>(),
    getUnifiedSearch: jest.fn<Promise<unknown>, unknown[]>(),
    getTask: jest.fn<Promise<unknown>, unknown[]>(),
    listAssignableUsers: jest.fn<Promise<unknown>, unknown[]>(),
};
/** The real module, with the named reads answered here. */
const withMocks = (path: string, ...names: (keyof typeof mocks)[]) => ({
    ...(jest.requireActual(path) as object),
    ...Object.fromEntries(names.map((n) => [n, (...a: unknown[]) => mocks[n](...a)])),
});
jest.mock('@/app-layer/usecases/catalog', () => withMocks('@/app-layer/usecases/catalog', 'listItems'));
jest.mock('@/app-layer/usecases/cost-entry', () =>
    withMocks('@/app-layer/usecases/cost-entry', 'listCostEntries', 'getCostEntry'));
jest.mock('@/app-layer/usecases/diary-treatment', () =>
    withMocks('@/app-layer/usecases/diary-treatment', 'getDiaryTreatmentDefinition'));
jest.mock('@/app-layer/usecases/exchange', () => withMocks('@/app-layer/usecases/exchange', 'listMyListings'));
jest.mock('@/app-layer/usecases/farm-activity-correction', () =>
    withMocks('@/app-layer/usecases/farm-activity-correction', 'getFarmActivityDefinition'));
jest.mock('@/app-layer/usecases/inventory', () => withMocks('@/app-layer/usecases/inventory', 'listLots'));
jest.mock('@/app-layer/usecases/journal', () => withMocks('@/app-layer/usecases/journal', 'listLogEntriesPaginated'));
jest.mock('@/app-layer/usecases/modules', () => withMocks('@/app-layer/usecases/modules', 'isModuleAvailable'));
jest.mock('@/app-layer/usecases/parcel', () => withMocks('@/app-layer/usecases/parcel', 'listParcelPlaceOptions'));
jest.mock('@/app-layer/usecases/search', () => withMocks('@/app-layer/usecases/search', 'getUnifiedSearch'));
jest.mock('@/app-layer/usecases/task', () => withMocks('@/app-layer/usecases/task', 'getTask'));
jest.mock('@/app-layer/usecases/tenant-admin', () => ({
    listAssignableUsers: (...a: unknown[]) => mocks.listAssignableUsers(...a),
}));

import type { OpenRecord } from '@/app-layer/ai/assistant/open-record';
import { readFileSync } from 'fs';
import path from 'path';

import {
    CHANGE_FIELDS,
    CHANGE_SUBJECTS,
    ChangeDraftSchema,
    type ChangeSubject,
} from '@/app-layer/ai/assistant/change-draft';
import { CHANGE_DEFS } from '@/app-layer/ai/assistant/changes';
import { PROPOSAL_KINDS } from '@/app-layer/ai/assistant/propose';
import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { UpdateItemSchema } from '@/app-layer/schemas/catalog.schemas';
import { UpdateListingSchema } from '@/app-layer/schemas/exchange.schemas';
import { UpdateCostEntrySchema } from '@/app-layer/schemas/grain.schemas';
import { AdjustSchema } from '@/app-layer/schemas/inventory.schemas';
import {
    AssignTaskSchema,
    CorrectDiaryTreatmentSchema,
    CorrectFarmActivitySchema,
    UpdateTaskSchema,
} from '@/lib/schemas';
import { makeRequestContext } from '../../helpers/make-context';
import { blankNonCode } from '../../helpers/blank-non-code';
import { PROPOSAL_KIND_ROUTE } from '../../helpers/proposal-kind-routes';

const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' });
const ask = (args: Record<string, unknown>, changes: readonly ChangeSubject[] = CHANGE_SUBJECTS) =>
    runTool(ctx, 'propose_change', JSON.stringify(args), { farmData: true, proposals: PROPOSAL_KINDS, changes });
const draftOf = async (args: Record<string, unknown>) => (await ask(args)).proposal?.draft as Record<string, unknown>;

const row = (id: string, kind: string | null, productName: string | null, occurredOn: string, over = {}) => ({
    title: null,
    operationParcel: { parcel: { name: 'Парцел 1' } },
    treatment: {
        treatmentGroupId: id, occurredOn, kind, productName,
        blockNames: ['Север'], mayCorrect: true, ...over,
    },
});
const DIARY = [
    row('g3', 'HARVEST', null, '2026-12-20'),
    row('g2', 'SPRAY', 'Децис', '2026-12-18'),
    row('g1', 'SPRAY', 'Корсар', '2026-12-10'),
    row('g0', null, null, '2026-12-01'),
];
const LINES = [{ parcelId: 'p1', locationId: 'north' }, { parcelId: 'p2', locationId: 'north' }];
const P = (id: string, name: string, locationId: string, locationName: string) => ({
    id, name, displayName: null, cadastralId: null, cropType: 'Wheat', locationId, locationName,
});
const COST = (id: string, amount: number, supplier: string | null) => ({
    id, amount: String(amount), currency: 'EUR', category: 'FUEL', supplier, description: 'частна бележка',
    incurredOn: '2026-12-15T00:00:00.000Z', item: null, location: null, parcel: null,
});
const ITEM = (id: string, name: string) => ({
    id, name, reorderLevel: '5', quarantinePeriodDays: 30, defaultUnit: { id: 'x', key: 'litre', symbol: 'л', measure: 'VOLUME' },
});
const LOT = (id: string, name: string, lotCode: string) => ({
    id, lotCode, quantityOnHand: 120, item: { name }, unit: { symbol: 'л' }, location: { name: 'Навес' },
});

const LISTING = (id: string, commodity: string, tonnes: number, status: string) => ({
    id, commodity, quantityTonnes: String(tonnes), pricePerTonne: '210', side: 'SELL', regionCode: 'BG-15', status,
    description: 'частна бележка', inquiries: [{ inquirerContact: 'чужд телефон' }],
});

beforeEach(() => {
    for (const m of Object.values(mocks)) m.mockReset();
    mocks.isModuleAvailable.mockResolvedValue(true);
    mocks.listLogEntriesPaginated.mockResolvedValue({ items: DIARY });
    mocks.getDiaryTreatmentDefinition.mockResolvedValue({
        version: 4, occurredOn: '2026-12-18', kind: 'SPRAY', productName: 'Децис', doseValue: 0.05,
        doseUnitSymbol: 'л/дка', waterRateValue: 20, targetNote: 'въшки', quarantinePeriodDays: 30, lines: LINES,
    });
    mocks.getFarmActivityDefinition.mockResolvedValue({
        version: 2, occurredOn: '2026-12-20', kind: 'HARVEST', harvestKg: 5000, lines: LINES,
    });
    mocks.listParcelPlaceOptions.mockResolvedValue([
        P('p1', 'Парцел 1', 'north', 'Север'), P('p2', 'Парцел 2', 'north', 'Север'),
        P('p3', 'Парцел 3', 'north', 'Север'), P('p4', 'Парцел 4', 'south', 'Юг'),
    ]);
    mocks.listCostEntries.mockResolvedValue({ rows: [COST('c1', 300, 'Лукойл'), COST('c2', 450, 'Петрол')] });
    mocks.getCostEntry.mockImplementation(async (_ctx, id) => (id === 'c1' ? COST('c1', 300, 'Лукойл') : COST('c2', 450, 'Петрол')));
    mocks.getUnifiedSearch.mockResolvedValue({
        hits: [{ type: 'task', id: 't1', title: 'Проверка на помпата' }, { type: 'item', id: 'i9', title: 'Помпа' }],
    });
    mocks.getTask.mockResolvedValue({
        id: 't1', title: 'Проверка на помпата', description: 'стар текст', dueAt: '2026-12-26T10:00:00.000Z', assigneeUserId: 'u2',
    });
    mocks.listAssignableUsers.mockResolvedValue([
        { id: 'u2', name: 'Иван Тестов' }, { id: 'u3', name: 'Мария Тестова' }, { id: 'u4', name: 'Мария Пробна' },
    ]);
    mocks.listItems.mockResolvedValue([ITEM('i1', 'Дизел'), ITEM('i2', 'Селитра')]);
    mocks.listLots.mockResolvedValue([LOT('l1', 'Дизел', 'Д-1'), LOT('l2', 'Селитра', 'С-1'), LOT('l3', 'Селитра', 'С-2')]);
    mocks.listMyListings.mockResolvedValue([LISTING('x1', 'wheat', 20, 'ACTIVE'), LISTING('x2', 'maize', 50, 'ACTIVE'), LISTING('x3', 'barley', 5, 'WITHDRAWN')]);
});

describe('the record, and what it says now', () => {
    it('a spraying: the version it was read at, and the value beside the new one', async () => {
        expect(await draftOf({ subject: 'diary_record', name: 'Децис', set: { dose: 0.06 } })).toEqual({
            subject: 'diary_record', recordId: 'g2', recordKind: 'treatment', version: 4,
            label: 'Пръскане, Децис, Север, 18.12.2026',
            changes: [{ field: 'dose', from: 0.05, to: 0.06 }],
        });
    });

    it('«тук беше 3 литра»: the record on the screen, found by its own id', async () => {
        const one = async (openRecord?: OpenRecord) =>
            runTool(ctx, 'propose_change', JSON.stringify({ subject: 'diary_record', onScreen: true, set: { dose: 0.3 } }), {
                farmData: true, proposals: PROPOSAL_KINDS, changes: CHANGE_SUBJECTS, openRecord,
            });
        mocks.listLogEntriesPaginated.mockResolvedValue({ items: [DIARY[2]] });
        const out = await one({ kind: 'diary_record', id: 'entry-7' });
        expect(out.proposal?.draft).toMatchObject({ subject: 'diary_record', recordId: 'g1' });
        expect(mocks.listLogEntriesPaginated).toHaveBeenCalledWith(ctx, { limit: 1, filters: { entryId: 'entry-7' } });
        // It is gone, or belongs to somebody else: nothing is prepared.
        mocks.listLogEntriesPaginated.mockResolvedValue({ items: [] });
        expect((await one({ kind: 'diary_record', id: 'entry-7' })).proposal).toBeNull();
        // A task is on the screen, so the words decide, and they say nothing.
        mocks.listLogEntriesPaginated.mockResolvedValue({ items: DIARY });
        expect((await one({ kind: 'task', id: 'w1' })).proposal).toBeNull();
    });

    it('«последното» is the newest that fits, a harvest included', async () => {
        expect(await draftOf({ subject: 'diary_record', latest: true, set: { harvestKg: 5200 } })).toMatchObject({
            recordId: 'g3', recordKind: 'activity', version: 2, changes: [{ field: 'harvestKg', from: 5000, to: 5200 }],
        });
        expect(await draftOf({ subject: 'diary_record', work: 'SPRAY', latest: true, set: { dose: 1 } }))
            .toMatchObject({ recordId: 'g2' });
    });

    it('an expense, by the amount it has now', async () => {
        const draft = await draftOf({ subject: 'expense', amountNow: 300, set: { amount: 330, supplier: 'ОМВ' } });
        expect(draft).toMatchObject({
            recordId: 'c1',
            changes: [{ field: 'amount', from: 300, to: 330 }, { field: 'supplier', from: 'Лукойл', to: 'ОМВ' }],
        });
    });

    it('a task: its day in the farm’s own time, and no name of a colleague', async () => {
        const out = await ask({ subject: 'task', name: 'помпата', set: { dueOn: null, forMe: true } });
        expect(out.proposal?.draft).toMatchObject({
            recordId: 't1',
            changes: [{ field: 'dueOn', from: '2026-12-26', to: null }, { field: 'assignee', to: 'u1' }],
        });
        expect(out.content).not.toMatch(/Тестов|u2/);
    });

    it('a product and a count carry the unit the number is in', async () => {
        expect(await draftOf({ subject: 'product', name: 'дизел', set: { minimumStock: 20, unit: 'л' } }))
            .toMatchObject({ recordId: 'i1', unitSymbol: 'л', changes: [{ field: 'minimumStock', from: 5, to: 20 }] });
        expect(await draftOf({ subject: 'stock_count', name: 'дизел', set: { quantity: 0 } }))
            .toMatchObject({ recordId: 'l1', unitSymbol: 'л', changes: [{ field: 'quantity', from: 120, to: 0 }] });
    });

    it('my own listing: its price now, and by agreement', async () => {
        const out = await ask({ subject: 'listing', name: 'пшеница', set: { pricePerTonne: null, quantityTonnes: 15 } });
        expect(out.proposal?.draft).toMatchObject({
            subject: 'listing', recordId: 'x1',
            changes: [{ field: 'quantityTonnes', from: 20, to: 15 }, { field: 'pricePerTonne', from: 210, to: null }],
        });
        expect(out.content).not.toMatch(/чужд телефон|частна бележка/);
    });

    it('the old text of a note never goes back to the model', async () => {
        for (const args of [
            { subject: 'task', name: 'помпата', set: { description: 'нов текст' } },
            { subject: 'expense', amountNow: 300, set: { description: 'нов текст' } },
        ]) {
            const out = await ask(args);
            expect(out.proposal?.draft).toMatchObject({ changes: [{ field: 'description', to: 'нов текст' }] });
            expect(out.content).not.toMatch(/стар текст|частна бележка/);
        }
    });
});

describe('parcels', () => {
    const change = (set: Record<string, unknown>) => ({ subject: 'diary_record', name: 'Децис', set });

    it('added from the record’s own block, taken out from its own list', async () => {
        expect(await draftOf(change({ addParcels: ['Парцел 3'], removeParcels: ['Парцел 1'] }))).toMatchObject({
            changes: [
                { field: 'addParcels', parcels: [{ id: 'p3', label: 'Север · Парцел 3' }] },
                { field: 'removeParcels', parcels: [{ id: 'p1', label: 'Север · Парцел 1' }] },
            ],
        });
    });

    it.each([
        ['one of another block', { addParcels: ['Парцел 4'] }],
        ['one it already has', { addParcels: ['Парцел 1'] }],
        ['one it has not', { removeParcels: ['Парцел 3'] }],
    ])('%s is asked about, never guessed', async (_what, set) => {
        const out = await ask(change(set));
        expect(out.proposal).toBeNull();
        expect(JSON.parse(out.content).unresolved).toHaveLength(1);
    });

    it('taking out every parcel is a deletion, which has its own screen', async () => {
        const out = await ask(change({ removeParcels: ['Парцел 1', 'Парцел 2'] }));
        expect(out.proposal).toBeNull();
        expect(out.content).toContain('open_screen');
    });
});

describe('what is not prepared', () => {
    it.each<[string, Record<string, unknown>, RegExp]>([
        ['two sprayings and nothing to tell them apart', { subject: 'diary_record', work: 'SPRAY', set: { dose: 1 } }, /Децис.*Корсар/],
        ['two batches of one product', { subject: 'stock_count', name: 'селитра', set: { quantity: 1 } }, /С-1.*С-2/],
        ['two expenses', { subject: 'expense', name: 'гориво', set: { amount: 1 } }, /Лукойл.*Петрол/],
        ['a listing already taken down', { subject: 'listing', name: 'ечемик', set: { quantityTonnes: 4 } }, /which record/],
        ['two listings', { subject: 'listing', name: 'продажба', set: { quantityTonnes: 4 } }, /[Пп]шеница.*[Цц]аревица/],
        ['a record nobody has', { subject: 'product', name: 'карате', set: { minimumStock: 1 } }, /which record[^]*propose_grain_form/],
        ['a free-hand note', { subject: 'diary_record', day: '2026-12-01', name: 'бележка', set: { dose: 1 } }, /which record[^]*propose_diary_form/],
        ['two colleagues of one name', { subject: 'task', name: 'помпата', set: { assigneeName: 'Мария' } }, /"what":"person"/],
        ['a harvest weight on a spraying', { subject: 'diary_record', name: 'Децис', set: { harvestKg: 5 } }, /no harvestKg/],
        ['a dose on an expense', { subject: 'expense', amountNow: 300, set: { dose: 5 } }, /no dose/],
        ['a day that has not come', { subject: 'diary_record', name: 'Децис', set: { date: '2099-01-01' } }, /future/],
        ['another unit', { subject: 'stock_count', name: 'дизел', set: { quantity: 2, unit: 'тона' } }, /counted in «л»/],
        ['what it already says', { subject: 'product', name: 'дизел', set: { minimumStock: 5 } }, /already says/],
        ['nothing to change', { subject: 'task', name: 'помпата', set: {} }, /what is to be changed/],
    ])('%s', async (_what, args, says) => {
        const out = await ask(args);
        expect(out).toMatchObject({ ok: true, proposal: null });
        expect(out.content).toMatch(says);
        expect(out.content).not.toMatch(/Тестова|Пробна/);
    });

    it('a record this person may not correct is not offered', async () => {
        mocks.listLogEntriesPaginated.mockResolvedValue({ items: [row('g9', 'SPRAY', 'Децис', '2026-12-18', { mayCorrect: false })] });
        const out = await ask({ subject: 'diary_record', name: 'Децис', set: { dose: 1 } });
        expect(out.proposal).toBeNull();
        expect(mocks.getDiaryTreatmentDefinition).not.toHaveBeenCalled();
    });

    it.each([
        ['an id', { subject: 'task', name: 'помпата', recordId: 't1', set: { dueOn: null } }],
        ['a colleague’s id', { subject: 'task', name: 'помпата', set: { assignee: 'u2' } }],
        ['a price below zero', { subject: 'expense', amountNow: 300, set: { amount: -1 } }],
        ['a day that does not exist', { subject: 'task', name: 'помпата', set: { dueOn: '2026-02-31' } }],
    ])('refuses %s', async (_what, args) => {
        expect(await ask(args)).toMatchObject({ ok: false, proposal: null });
    });
});

describe('which corrections are offered', () => {
    const subjects = (changes?: readonly ChangeSubject[]) => {
        const def = toolDefs({ farmData: true, proposals: PROPOSAL_KINDS, changes }).find((d) => d.name === 'propose_change');
        return def && (def.parameters as { properties: { subject: { enum: string[] } } }).properties.subject.enum;
    };

    it('only the records whose form the app has', async () => {
        expect(subjects(['task', 'expense'])).toEqual(['task', 'expense']);
        expect(subjects([])).toBeUndefined();
        expect(subjects()).toBeUndefined();
        const out = await ask({ subject: 'product', name: 'дизел', set: { minimumStock: 1 } }, ['task']);
        expect(out.proposal).toBeNull();
        expect(mocks.listItems).not.toHaveBeenCalled();
    });

    it.each(CHANGE_SUBJECTS)('%s: nothing is read while its module is off, the one its save asks for', async (subject) => {
        const source = blankNonCode(readFileSync(
            path.join(process.cwd(), 'src/app/api/t/[tenantSlug]', PROPOSAL_KIND_ROUTE[`change.${subject}`]!, 'route.ts'), 'utf8',
        ));
        const gates = new Set([...source.matchAll(/assertModuleEnabled\(\s*ctx\s*,\s*'([A-Z_]+)'\s*\)/g)].map((m) => m[1]));
        const { module } = CHANGE_DEFS[subject];
        expect([...gates]).toEqual(module ? [module] : []);
        if (!module) return;
        mocks.isModuleAvailable.mockImplementation(async (_ctx, key) => key !== module);
        const out = await ask({ subject, name: 'дизел', set: { quantity: 1 } });
        expect(out.proposal).toBeNull();
        for (const read of ['listItems', 'listCostEntries', 'listLogEntriesPaginated', 'listLots', 'listMyListings'] as const) {
            expect(mocks[read]).not.toHaveBeenCalled();
        }
    });
});

describe('every field has somewhere to be saved', () => {
    /** Draft field → the body it is saved with, and its name there. */
    const treatment = CorrectDiaryTreatmentSchema.shape;
    const activity = CorrectFarmActivitySchema.shape;
    const SAVED: Record<ChangeSubject, Record<string, readonly [Record<string, unknown>, string]>> = {
        task: {
            newName: [UpdateTaskSchema.shape, 'title'],
            description: [UpdateTaskSchema.shape, 'description'],
            dueOn: [UpdateTaskSchema.shape, 'dueAt'],
            assignee: [AssignTaskSchema.shape, 'assigneeUserId'],
        },
        diary_record: {
            date: [treatment, 'occurredOn'],
            // The form finds the product by its name, as it does for a new one.
            productName: [treatment, 'productItemId'],
            dose: [treatment, 'doseValue'],
            doseUnitLabel: [treatment, 'doseUnitId'],
            waterRate: [treatment, 'waterRateValue'],
            targetNote: [treatment, 'targetNote'],
            quarantineDays: [treatment, 'quarantinePeriodDays'],
            harvestKg: [activity, 'harvestKg'],
            addParcels: [activity, 'parcels'],
            removeParcels: [treatment, 'parcels'],
        },
        expense: {
            amount: [UpdateCostEntrySchema.shape, 'amount'],
            category: [UpdateCostEntrySchema.shape, 'category'],
            date: [UpdateCostEntrySchema.shape, 'incurredOn'],
            supplier: [UpdateCostEntrySchema.shape, 'supplier'],
            description: [UpdateCostEntrySchema.shape, 'description'],
        },
        product: {
            newName: [UpdateItemSchema.shape, 'name'],
            minimumStock: [UpdateItemSchema.shape, 'reorderLevel'],
            quarantineDays: [UpdateItemSchema.shape, 'quarantinePeriodDays'],
        },
        // The form turns what was counted into the difference it posts.
        stock_count: { quantity: [AdjustSchema.shape, 'delta'] },
        listing: {
            quantityTonnes: [UpdateListingSchema.shape, 'quantityTonnes'],
            pricePerTonne: [UpdateListingSchema.shape, 'pricePerTonne'],
            description: [UpdateListingSchema.shape, 'description'],
        },
    };
    /** Words the tool takes that become another field, or none. */
    const BECOMES: Record<string, string | null> = { assigneeName: 'assignee', forMe: 'assignee', unit: null };

    it.each(CHANGE_SUBJECTS)('%s', (subject) => {
        const offered = CHANGE_DEFS[subject].fields.flatMap((f) => (f in BECOMES ? (BECOMES[f] ?? []) : f));
        expect([...new Set(offered)].sort()).toEqual(Object.keys(SAVED[subject]).sort());
        const lost = Object.entries(SAVED[subject]).filter(([, [body, name]]) => !(name in body)).map(([field]) => field);
        expect(lost).toEqual([]);
    });

    it('control: the draft holds these fields and no others', () => {
        const used = new Set(Object.values(SAVED).flatMap((fields) => Object.keys(fields)));
        expect([...used].sort()).toEqual([...CHANGE_FIELDS].sort());
        const ok = { subject: 'task', recordId: 't', label: 'x', changes: [{ field: 'dueOn', to: null }] };
        expect(ChangeDraftSchema.safeParse(ok).success).toBe(true);
        expect(ChangeDraftSchema.safeParse({ ...ok, changes: [] }).success).toBe(false);
        expect(ChangeDraftSchema.safeParse({ ...ok, changes: [{ field: 'dueOn' }] }).success).toBe(false);
        expect(ChangeDraftSchema.safeParse({ ...ok, tenantId: 't2' }).success).toBe(false);
    });
});
