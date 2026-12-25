/**
 * A paper read a second time (#3899): the purchase that is in «Разходи»
 * already, by its total and its day.
 */
const recorded = jest.fn();
jest.mock('@/app-layer/repositories/CostEntryRepository', () => ({
    CostEntryRepository: { amountsOnDays: (...a: unknown[]) => recorded(...a) },
}));
const available = jest.fn();
jest.mock('@/app-layer/usecases/modules', () => ({ isModuleAvailable: (...a: unknown[]) => available(...a) }));
jest.mock('@/lib/db-context', () => ({ runInTenantContext: async (_ctx: unknown, run: (db: unknown) => unknown) => run({}) }));

import { alreadyInCosts } from '@/app-layer/usecases/already-in-costs';
import { makeRequestContext } from '../helpers/make-context';

const ctx = makeRequestContext('OWNER');
const DAY = '2026-12-20';
const line = (total: number | undefined, day: string | undefined = DAY) => ({ day, total });

beforeEach(() => {
    jest.clearAllMocks();
    available.mockResolvedValue(true);
    recorded.mockResolvedValue([{ day: DAY, amount: 400 }, { day: DAY, amount: 19.99 }]);
});

it('finds the same total on the same day, to the cent', async () => {
    expect(await alreadyInCosts(ctx, [line(12), line(400), line(19.990000001), line(400, '2026-12-19'), line(20)])).toEqual([1, 2]);
});

it('takes one recorded expense for one line and no more', async () => {
    expect(await alreadyInCosts(ctx, [line(400), line(400)])).toEqual([0]);
});

it('asks nothing when there is nothing to compare, or no «Разходи»', async () => {
    expect(await alreadyInCosts(ctx, [line(undefined), { day: undefined, total: 5 }, line(5, 'вчера')])).toEqual([]);
    available.mockResolvedValue(false);
    expect(await alreadyInCosts(ctx, [line(400)])).toEqual([]);
    expect(recorded).not.toHaveBeenCalled();
});
