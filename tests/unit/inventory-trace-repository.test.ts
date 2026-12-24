/**
 * The repository half of the honest trace bounds: the level reads are
 * ORDERED (a cut keeps the same links every time) and take what the caller
 * passes (the walk passes cap + 1 to see a cut), and the depth probe is ONE
 * batched existence read asking for a neighbour outside the visited set.
 */
import { InventoryRepository } from '@/app-layer/repositories/InventoryRepository';
import { TRACE_LEVEL_LINK_CAP } from '@/lib/inventory/trace-walk';
import { makeRequestContext } from '../helpers/make-context';
import type { PrismaTx } from '@/lib/db-context';

const findMany = jest.fn().mockResolvedValue([]);
const findFirst = jest.fn();
const db = { lotLink: { findMany, findFirst } } as unknown as PrismaTx;
const ctx = makeRequestContext('EDITOR', { userId: 'u1', tenantId: 't1', tenantSlug: 'acme' });

beforeEach(() => {
    jest.clearAllMocks();
    findMany.mockResolvedValue([]);
});

describe('InventoryRepository trace reads', () => {
    it.each([
        ['listParentLinks', 'childLotId', 'parentLot'],
        ['listChildLinks', 'parentLotId', 'childLot'],
    ] as const)('%s orders by link id, takes what the walk asks for and skips archived lots', async (method, key, neighbour) => {
        await InventoryRepository[method](db, ctx, ['a', 'b'], TRACE_LEVEL_LINK_CAP + 1);
        const args = findMany.mock.calls[0][0];
        expect(args.where).toEqual({ tenantId: 't1', [key]: { in: ['a', 'b'] }, [neighbour]: { deletedAt: null } });
        expect(args.orderBy).toEqual({ id: 'asc' });
        expect(args.take).toBe(501);
    });

    it.each([['listParentLinks'], ['listChildLinks']] as const)('%s defaults to the cap itself', async (method) => {
        await InventoryRepository[method](db, ctx, ['a']);
        expect(findMany.mock.calls[0][0].take).toBe(TRACE_LEVEL_LINK_CAP);
    });

    it.each([
        ['hasUnvisitedParent', 'childLotId', 'parentLotId', 'parentLot'],
        ['hasUnvisitedChild', 'parentLotId', 'childLotId', 'childLot'],
    ] as const)('%s is one existence read for a neighbour outside the visited set', async (method, from, to, neighbour) => {
        findFirst.mockResolvedValueOnce({ id: 'l1' });
        await expect(InventoryRepository[method](db, ctx, ['f1', 'f2'], ['R', 'f1', 'f2'])).resolves.toBe(true);
        expect(findFirst).toHaveBeenCalledTimes(1);
        expect(findFirst.mock.calls[0][0].where).toEqual({
            tenantId: 't1',
            [from]: { in: ['f1', 'f2'] },
            [to]: { notIn: ['R', 'f1', 'f2'] },
            // Or a trace would be called cut because of a lot it leaves out.
            [neighbour]: { deletedAt: null },
        });

        findFirst.mockResolvedValueOnce(null);
        await expect(InventoryRepository[method](db, ctx, ['f1'], ['R'])).resolves.toBe(false);
    });

    it('an empty frontier reads nothing', async () => {
        await expect(InventoryRepository.hasUnvisitedParent(db, ctx, [], ['R'])).resolves.toBe(false);
        await expect(InventoryRepository.listChildLinks(db, ctx, [])).resolves.toEqual([]);
        expect(findFirst).not.toHaveBeenCalled();
        expect(findMany).not.toHaveBeenCalled();
    });
});
