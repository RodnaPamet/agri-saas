/**
 * What the store did for a diary record, read back (#3887): the quantity in
 * the lots' own unit, a shortage said as a shortage, and silence when there is
 * nothing to say.
 */
jest.mock('@/app-layer/usecases/stock-consumption', () => ({ movementsOfUse: jest.fn() }));
jest.mock('@/app-layer/repositories/InventoryRepository', () => ({
    InventoryRepository: { onHandByUnit: jest.fn() },
}));

import { InventoryRepository } from '@/app-layer/repositories/InventoryRepository';
import { movementsOfUse } from '@/app-layer/usecases/stock-consumption';
import { stockOfRecord } from '@/app-layer/usecases/stock-use-read';
import type { PrismaTx } from '@/lib/db-context';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('EDITOR');
const kg = { key: 'kg', symbol: 'кг' };
const lot = (id: string, unitCostAmount: number | null) => ({ id, lotCode: id, itemId: 'npk', unitCostAmount, unit: kg });

function db(lines: { stockNote: string | null }[], lots: unknown[] = []) {
    const findLines = jest.fn(async () => lines.map((l, i) => ({ id: `line-${i}`, productItemId: 'npk', ...l })));
    const tx = { operationParcel: { findMany: findLines }, inventoryLot: { findMany: jest.fn(async () => lots) } };
    return { tx: tx as unknown as PrismaTx, findLines };
}
const onHand = (quantity: number) =>
    jest.mocked(InventoryRepository.onHandByUnit).mockResolvedValue([{ quantity, unitKey: 'kg' }] as never);
const moved = (...rows: { lotId: string; quantityDelta: number; reversed: boolean }[]) =>
    jest.mocked(movementsOfUse).mockResolvedValue(rows as never);

beforeEach(() => jest.clearAllMocks());

it('says nothing for a record without a finished product line', async () => {
    const { tx, findLines } = db([]);
    await expect(stockOfRecord(tx, ctx, { taskIds: ['t1'] })).resolves.toBeNull();
    expect(findLines).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ tenantId: ctx.tenantId, status: 'DONE' }) }),
    );
    expect(movementsOfUse).not.toHaveBeenCalled();
});

it('adds up what each lot gave, leaving out what was given back', async () => {
    const { tx } = db([{ stockNote: null }], [lot('a', 1.2), lot('b', null)]);
    moved(
        { lotId: 'a', quantityDelta: -30, reversed: false },
        { lotId: 'b', quantityDelta: -12.5, reversed: false },
        { lotId: 'a', quantityDelta: -99, reversed: true },
    );
    onHand(100);
    const read = await stockOfRecord(tx, ctx, { lineId: 'line-0' });
    expect(read).toMatchObject({ status: 'DEDUCTED', used: { quantity: 42.5, unit: kg }, shortBy: null });
    expect(read?.lots.map((l) => [l.lotId, l.quantity, l.priced])).toEqual([['a', 30, true], ['b', 12.5, false]]);
});

it('says how much is missing when the store went below zero', async () => {
    const { tx } = db([{ stockNote: null }], [lot('a', 1)]);
    moved({ lotId: 'a', quantityDelta: -30, reversed: false });
    onHand(-5);
    await expect(stockOfRecord(tx, ctx, { taskIds: ['t1'] })).resolves.toMatchObject({ status: 'SHORT', shortBy: 5 });
});
