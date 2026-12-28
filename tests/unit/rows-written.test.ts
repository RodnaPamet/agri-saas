/**
 * Two overlapping sweeps must not both push (#2929). `createMany` answers a
 * count; `rowsWrittenBy` turns a SHORT count into the rows this run wrote.
 */
import { newRowId, rowsWrittenBy } from '@/app-layer/notifications/rows-written';

describe('rowsWrittenBy', () => {
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const inTable = (...ids: string[]) => {
        const findMany = jest.fn().mockResolvedValue(ids.map((id) => ({ id })));
        return { db: { notification: { findMany } } as never, findMany };
    };

    it('all written: every row, and nothing is read', async () => {
        const { db, findMany } = inTable();
        expect(await rowsWrittenBy(db, rows, 3)).toEqual(rows);
        expect(findMany).not.toHaveBeenCalled();
    });

    it('none written: no row, and nothing is read', async () => {
        const { db, findMany } = inTable('a');
        expect(await rowsWrittenBy(db, rows, 0)).toEqual([]);
        expect(findMany).not.toHaveBeenCalled();
    });

    it('some written: only the ones whose own id is in the table', async () => {
        const { db } = inTable('b');
        expect(await rowsWrittenBy(db, rows, 1)).toEqual([{ id: 'b' }]);
    });
});

describe('newRowId', () => {
    it('is an id the live stream’s catch-up accepts', () => {
        expect(newRowId()).toMatch(/^[a-z0-9]{20,32}$/i);
        expect(newRowId()).not.toBe(newRowId());
    });
});
