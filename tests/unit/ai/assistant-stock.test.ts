/**
 * What the assistant says is in «Склад», and a product's name with a slip in
 * it (#3977).
 */
const lots = jest.fn();
const items = jest.fn();
jest.mock('@/app-layer/usecases/inventory', () => ({
    ...jest.requireActual('@/app-layer/usecases/inventory'),
    listLots: (...a: unknown[]) => lots(...a),
}));
jest.mock('@/app-layer/usecases/catalog', () => ({
    ...jest.requireActual('@/app-layer/usecases/catalog'),
    listItems: (...a: unknown[]) => items(...a),
}));

import { stockOnHand } from '@/app-layer/ai/assistant/stock';
import { runTool, toolDefs } from '@/app-layer/ai/assistant/tools';
import { makeRequestContext } from '../../helpers/make-context';

const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1' });
const item = (id: string, name: string, reorderLevel: string | null = null, category = 'FERTILIZER') => ({ id, name, reorderLevel, category });
const lot = (itemId: string, name: string, quantityOnHand: number, unitCostAmount: number | null, unit = 'кг', category = 'FERTILIZER') => ({
    id: `${itemId}-${quantityOnHand}-${unit}`, item: { id: itemId, name, category }, unit: { id: unit, symbol: unit }, quantityOnHand, unitCostAmount,
});
const ACCESS = { farmData: true, proposals: ['stock_receipt'] as const };

beforeEach(() => {
    jest.clearAllMocks();
    items.mockResolvedValue([item('i1', 'Карбамид', '500'), item('i2', 'Белуре', null, 'PESTICIDE'), item('i3', 'Амониева селитра'), item('i4', 'Пшеница', null, 'HARVESTED_PRODUCE')]);
    lots.mockResolvedValue([
        lot('i1', 'Карбамид', 150.1, 0.52), lot('i1', 'Карбамид', 200.2, 0.48), lot('i1', 'Карбамид', 3, 0.5, 'л'),
        lot('i2', 'Белуре', 4, null, 'л', 'PESTICIDE'), lot('i4', 'Пшеница', 9000, 0.2, 'кг', 'HARVESTED_PRODUCE'),
    ]);
});

describe('what is in the store', () => {
    it('adds the lots of one product up, by unit, with the last price and the value', async () => {
        const { rows } = await stockOnHand(ctx, { name: 'карбамид' });
        expect(rows).toEqual([
            { id: 'i1', product: 'Карбамид', onHand: 350.3, unit: 'кг', belowMinimum: true, lastPriceEur: 0.52, valueEur: 174.15 },
            { id: 'i1', product: 'Карбамид', onHand: 3, unit: 'л', belowMinimum: true, lastPriceEur: 0.5, valueEur: 1.5 },
        ]);
    });

    it('gives no value when a part of it has no price, and leaves the grain to its own figures', async () => {
        const { rows } = await stockOnHand(ctx, {});
        expect(rows.find((r) => r.product === 'Белуре')).toMatchObject({ lastPriceEur: null, valueEur: null });
        expect(rows.map((r) => r.product)).not.toContain('Пшеница');
        // An empty lot with no price takes nothing from the value.
        lots.mockResolvedValue([lot('i1', 'Карбамид', 0, null), lot('i1', 'Карбамид', 10, 0.5)]);
        expect((await stockOnHand(ctx, {})).rows[0]).toMatchObject({ onHand: 10, valueEur: 5 });
    });

    it('tells «none of it» from «no such product», and names the farm\'s own for a slip', async () => {
        expect(await stockOnHand(ctx, { name: 'селитра' })).toMatchObject({ rows: [], note: expect.stringContaining('none of it in the store: Амониева селитра') });
        const slip = await stockOnHand(ctx, { name: 'белите' });
        expect(slip).toMatchObject({ rows: [], products: ['Карбамид', 'Белуре', 'Амониева селитра'] });
    });

    it('says when there is more than it read', async () => {
        lots.mockResolvedValue(Array.from({ length: 41 }, (_, i) => lot(`p${i}`, `Продукт ${i}`, 1, 1)));
        expect(await stockOnHand(ctx, {})).toMatchObject({ hasMore: true });
        expect((await runTool(ctx, 'list_stock', '{}', ACCESS)).partial).toBe(true);
    });

    it('is not there while the farm\'s records may not be read', async () => {
        expect(toolDefs({ farmData: false }).map((d) => d.name)).not.toContain('list_stock');
        expect((await runTool(ctx, 'list_stock', '{}', { farmData: false })).ok).toBe(false);
        expect(lots).not.toHaveBeenCalled();
    });
});

describe('a product\'s name with a slip in it', () => {
    const deliver = async (args: object, farmData = true) =>
        JSON.parse((await runTool(ctx, 'propose_stock_receipt', JSON.stringify({ quantity: 100, unitLabel: 'kg', ...args }), { ...ACCESS, farmData })).content) as
            { prepared: boolean; note?: string; draft?: { productName: string } };

    it('asks when autocorrect may have changed it, and keeps the quantity', async () => {
        const asked = await deliver({ productName: 'белите' });
        expect(asked).toMatchObject({ prepared: false, understood: { quantity: 100 } });
        expect(asked.note).toContain('Белуре ли имате предвид?');
        expect((await deliver({ productName: 'белите', newProduct: true })).draft).toMatchObject({ productName: 'белите' });
    });

    it('one letter off is the farm\'s product', async () => {
        expect((await deliver({ productName: 'карбамит' })).draft).toMatchObject({ productName: 'Карбамид' });
    });

    it('a part of a name, a new product and a short word are taken as said', async () => {
        for (const productName of ['селитра', 'Децис', 'Калциев нитрат', 'сяра', 'Карбамид 46']) {
            expect((await deliver({ productName })).draft).toMatchObject({ productName });
        }
    });

    it('reads nothing while the farm\'s records may not be read', async () => {
        expect((await deliver({ productName: 'белите' }, false)).draft).toMatchObject({ productName: 'белите' });
        expect(items).not.toHaveBeenCalled();
    });
});
