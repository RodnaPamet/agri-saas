/**
 * The small pure pieces «Нова доставка» is built from. The delivery itself is
 * proven against Postgres in `tests/integration/stock-receipt.test.ts`.
 */
import { CostCategory, ItemCategory } from '@prisma/client';

import { ReceiveDeliverySchema, UpdateLotSchema } from '@/app-layer/schemas/inventory.schemas';
import { costCategoryForItem } from '@/lib/grain/consumption-category';
import { requestDigest } from '@/lib/http/request-digest';

describe('costCategoryForItem', () => {
    it.each<[ItemCategory, CostCategory]>([
        ['SEED', 'SEED'],
        ['PESTICIDE', 'PESTICIDE'],
        ['FERTILIZER', 'FERTILIZER'],
        ['AMENDMENT', 'FERTILIZER'],
        ['FUEL', 'FUEL'],
        ['HARVESTED_PRODUCE', 'OTHER'],
    ])('%s is a %s cost', (item, cost) => {
        expect(costCategoryForItem(item)).toBe(cost);
    });

    it('names a real cost category for every product category there is', () => {
        const categories = Object.values(ItemCategory);
        expect(categories.length).toBeGreaterThan(5);
        for (const c of categories) expect(Object.values(CostCategory)).toContain(costCategoryForItem(c));
    });
});

describe('requestDigest', () => {
    const body = { itemId: 'i-1', quantity: 5, newItem: undefined };

    it('is the same for the same body, whatever order it was written in', () => {
        expect(requestDigest('lot', { quantity: 5, itemId: 'i-1' })).toBe(requestDigest('lot', body));
    });

    it('differs for another figure and for another kind of request', () => {
        expect(requestDigest('lot', { ...body, quantity: 6 })).not.toBe(requestDigest('lot', body));
        expect(requestDigest('receipt', body)).not.toBe(requestDigest('lot', body));
    });
});

describe('ReceiveDeliverySchema', () => {
    const newItem = { name: 'Синт продукт', category: 'SEED', defaultUnitId: 'u-1' };
    const ok = (body: unknown) => ReceiveDeliverySchema.safeParse(body).success;

    it('takes exactly one of an existing and a new product', () => {
        expect(ok({ itemId: 'i-1', quantity: 5 })).toBe(true);
        expect(ok({ newItem, quantity: 5 })).toBe(true);
        expect(ok({ quantity: 5 })).toBe(false);
        expect(ok({ itemId: 'i-1', newItem, quantity: 5 })).toBe(false);
    });

    it('takes at most one price, and zero is one', () => {
        expect(ok({ itemId: 'i-1', quantity: 5, unitCostAmount: 0 })).toBe(true);
        expect(ok({ itemId: 'i-1', quantity: 5, unitCostAmount: null, totalCostAmount: 9 })).toBe(true);
        expect(ok({ itemId: 'i-1', quantity: 5, unitCostAmount: 1, totalCostAmount: 5 })).toBe(false);
        expect(ok({ itemId: 'i-1', quantity: 5, totalCostAmount: -1 })).toBe(false);
    });

    it('refuses a delivery of nothing, and a batch number too long to store', () => {
        expect(ok({ itemId: 'i-1', quantity: 0 })).toBe(false);
        expect(ok({ itemId: 'i-1', quantity: 5, lotCode: 'x'.repeat(121) })).toBe(false);
        expect(ok({ itemId: 'i-1', quantity: 5, supplier: 'x'.repeat(201) })).toBe(false);
    });
});

describe('UpdateLotSchema', () => {
    it('needs something to change; null is something', () => {
        expect(UpdateLotSchema.safeParse({}).success).toBe(false);
        expect(UpdateLotSchema.safeParse({ unitCostAmount: null }).success).toBe(true);
        expect(UpdateLotSchema.safeParse({ locationId: null }).success).toBe(true);
        expect(UpdateLotSchema.safeParse({ unitCostAmount: -1 }).success).toBe(false);
    });
});
