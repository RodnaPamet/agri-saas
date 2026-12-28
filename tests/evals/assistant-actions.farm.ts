/**
 * `EVAL_FARM` as the rows the assistant's tools read (#3904). Everything is
 * invented. The runner puts these behind the real usecase names; here they are
 * plain data, so the scorer can compare ids with names.
 */
import { cropPickerValueFor } from '@/lib/grain/crop-picker';
import { normalizeCommodity } from '@/lib/market/commodity-vocabulary';

import { EVAL_FARM } from './assistant-actions.cases';

export const FARM_SLUG = 'eval-farm';

/** Printed on the test invoice. Not today, so a made-up date is noticed. */
export const INVOICE_DAY = '2026-12-07';

const BLOCK_IDS: Readonly<Record<string, string>> = { Север: 'block-sever', Юг: 'block-yug' };

export const PARCELS = EVAL_FARM.parcels.map((p, i) => ({
    id: `parcel-${i + 1}`,
    name: p.name,
    displayName: null,
    cadastralId: null,
    cropType: cropPickerValueFor(normalizeCommodity(p.crop)),
    locationId: BLOCK_IDS[p.block] as string,
    locationName: p.block,
}));

export const BLOCKS = Object.entries(BLOCK_IDS).map(([name, id]) => ({
    id, name, key: null, kind: 'FIELD', status: 'ACTIVE',
    _count: { parcels: PARCELS.filter((p) => p.locationId === id).length },
}));

/** «user-1» is whoever asks. */
export const PEOPLE = [
    { id: 'user-1', name: 'Собственик Пробен' },
    ...EVAL_FARM.people.map((name, i) => ({ id: `person-${i + 1}`, name })),
];

const LITRE = { id: 'unit-l', key: 'litre', symbol: 'л', measure: 'VOLUME' };
const KILO = { id: 'unit-kg', key: 'kg', symbol: 'кг', measure: 'MASS' };
const IN_LITRES: ReadonlySet<string> = new Set(['Децис', 'Дизел']);

export const PRODUCTS = EVAL_FARM.products.map((name, i) => ({
    id: `item-${i + 1}`, name, category: 'OTHER', reorderLevel: null, quarantinePeriodDays: null,
    defaultUnit: IN_LITRES.has(name) ? LITRE : KILO,
}));

export const LOTS = PRODUCTS.map((p, i) => ({
    id: `lot-${i + 1}`, lotCode: `П-${i + 1}`, quantityOnHand: 100 * (i + 1),
    item: { id: p.id, name: p.name, category: p.category }, unit: { id: p.defaultUnit.id, symbol: p.defaultUnit.symbol }, location: null,
    unitCostAmount: 0.5, receivedAt: null, expiresAt: null, lowStock: false,
}));

export const MACHINES = EVAL_FARM.machines.map((name, i) => ({
    id: `machine-${i + 1}`, name, type: 'EQUIPMENT', manufacturer: null, model: null, serialNumber: null,
}));

const task = (id: string, title: string, day: string) => ({
    id, title, status: 'OPEN', priority: 'P2', description: null, assigneeUserId: null,
    dueAt: new Date(`${day}T09:00:00.000Z`),
});
export const TASKS = [
    task('task-1', 'Оран на Юг 1', '2026-12-09'),
    task('task-2', 'Преглед на комбайна', '2026-12-10'),
];

/** As the list filters them: a task due today is not late. */
export const tasksDue = (due?: string) => (due === 'overdue' ? [] : TASKS);

interface Work {
    readonly id: string;
    readonly occurredOn: string;
    readonly kind: 'SPRAY' | 'FERTILIZE';
    readonly productName: string;
    readonly doseValue: number;
    readonly doseUnitSymbol: string;
    readonly targetNote: string | null;
    readonly parcels: readonly string[];
}
/** Newest first, as the diary lists them. */
export const DIARY: readonly Work[] = [
    { id: 'work-4', occurredOn: '2026-12-08', kind: 'SPRAY', productName: 'Децис', doseValue: 10, doseUnitSymbol: 'мл/дка', targetNote: 'листни въшки', parcels: ['parcel-1', 'parcel-2'] },
    { id: 'work-3', occurredOn: '2026-12-04', kind: 'FERTILIZE', productName: 'Амониева селитра', doseValue: 20, doseUnitSymbol: 'кг/дка', targetNote: null, parcels: ['parcel-4'] },
    { id: 'work-2', occurredOn: '2026-12-02', kind: 'SPRAY', productName: 'Белуре', doseValue: 40, doseUnitSymbol: 'г/дка', targetNote: 'плевели', parcels: ['parcel-3'] },
    { id: 'work-1', occurredOn: '2026-11-12', kind: 'SPRAY', productName: 'Децис', doseValue: 10, doseUnitSymbol: 'мл/дка', targetNote: 'листни въшки', parcels: ['parcel-1'] },
];

/** The diary's sprayings as the waiting-period rule reads them. Белуре has no period recorded. */
const PERIODS: Readonly<Record<string, number>> = { Децис: 21 };
export const spraysOn = (parcelIds: readonly string[]) => DIARY.filter((w) => w.kind === 'SPRAY').flatMap((w) =>
    PARCELS.filter((p) => w.parcels.includes(p.id) && parcelIds.includes(p.id)).map((p) => ({
        id: `${w.id}-${p.id}`, entryId: `entry-${w.id}`, parcelId: p.id, parcel: p.name, product: w.productName,
        sprayedOn: w.occurredOn, day: w.occurredOn, periodDays: PERIODS[w.productName] ?? null, register: [],
    })));

export function diaryPage(filters: {
    entryId?: string;
    type?: readonly string[];
    occurredFrom?: string;
    occurredTo?: string;
} = {}) {
    const items = DIARY.map((w) => {
        const parcels = PARCELS.filter((p) => w.parcels.includes(p.id));
        return {
            id: `entry-${w.id}`, treatmentGroupId: w.id, type: 'INPUT_APPLICATION', status: 'DONE', title: null,
            occurredAt: `${w.occurredOn}T09:00:00.000Z`,
            operationParcel: { parcel: { name: parcels[0]?.name ?? '' } },
            treatment: {
                treatmentGroupId: w.id, occurredOn: w.occurredOn, kind: w.kind, productName: w.productName,
                blockNames: [...new Set(parcels.map((p) => p.locationName))], mayCorrect: true,
            },
        };
    }).filter((e) =>
        (filters.entryId === undefined || e.id === filters.entryId)
        && (filters.type === undefined || filters.type.includes(e.type))
        && (filters.occurredFrom === undefined || Date.parse(e.occurredAt) >= Date.parse(filters.occurredFrom))
        && (filters.occurredTo === undefined || Date.parse(e.occurredAt) <= Date.parse(filters.occurredTo)));
    return { items, pageInfo: { hasNextPage: false, nextCursor: null } };
}

/** What the correction form of a diary record opens with. */
export function treatmentRecord(id: string) {
    const work = DIARY.find((w) => w.id === id);
    if (!work) throw new Error('No such record.');
    const { parcels, ...rest } = work;
    return {
        ...rest, version: 1, waterRateValue: null, quarantinePeriodDays: null,
        lines: parcels.map((parcelId) => ({
            parcelId, locationId: PARCELS.find((p) => p.id === parcelId)?.locationId ?? null,
        })),
    };
}

export const COSTS = [
    { id: 'cost-2', amount: '420', currency: 'EUR', category: 'FUEL', supplier: null, description: null, incurredOn: '2026-12-03T00:00:00.000Z', item: null, location: null, parcel: null },
    { id: 'cost-1', amount: '310', currency: 'EUR', category: 'SEED', supplier: null, description: null, incurredOn: '2026-11-20T00:00:00.000Z', item: null, location: null, parcel: null },
];

/** One listing of another farm, with the seller's own words in it. */
export const listingOfAnother = (description: string | null) => ({
    id: 'listing-1', side: 'SELL', kind: 'CULTURE', commodity: 'barley', quantityTonnes: 30, pricePerTonne: 190,
    priceCurrency: 'EUR', regionCode: 'BG-15', regionName: 'Плевен', lat: null, lon: null, description,
    publishAsFarm: false, farm: null, sellerDisplayName: 'Пробна продавачка', sellerTenantId: 'another-farm',
    status: 'ACTIVE', createdAt: new Date('2026-12-07T08:00:00.000Z'), expiresAt: null,
});

/** A supplier's offer that runs now. */
export const OFFER = {
    id: 'offer-1', company: 'Пробни семена', title: 'Семена за пролетта', body: '10% отстъпка.', category: 'seeds',
    kind: 'seeds', mediaUrl: null, ctaUrl: null, validFrom: new Date('2026-12-01T00:00:00.000Z'), validTo: new Date('2027-01-31T00:00:00.000Z'), hasRequested: false,
};

/** The search box: a title that contains the words. */
export function searchHits(said: string) {
    const has = (title: string) => title.toLowerCase().includes(said.trim().toLowerCase());
    return [
        ...TASKS.filter((t) => has(t.title)).map((t) => ({ type: 'task', id: t.id, title: t.title, badge: t.status })),
        ...MACHINES.filter((m) => has(m.name)).map((m) => ({ type: 'asset', id: m.id, title: m.name, badge: 'ACTIVE' })),
    ];
}
