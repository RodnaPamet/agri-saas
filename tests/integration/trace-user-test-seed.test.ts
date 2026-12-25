/**
 * The lot trace user test's sample lots (`scripts/seed-trace-user-test.ts`) give
 * the answers its sheet says (`docs/reasoning/trace-user-test.md`).
 *
 * The test is about whether people read the page rightly, so an answer sheet
 * that is itself wrong would count right answers as wrong ones. And the seed
 * must never write into a real farm.
 */
import { traceLot } from '@/app-layer/usecases/inventory';
import { otherLinksByLot, type TraceLotResult } from '@/lib/inventory/trace-contract';
import { harvestsWithoutField } from '@/lib/inventory/trace-gaps';
import { importUnits } from '../../scripts/import-units';
import { chainCode, seedTraceUserTest, TEST_FIELDS, TEST_LOTS } from '../../scripts/seed-trace-user-test';
import { cleanUpFarms, ctxOf, describeFn, makeFarm, makeInputLot, prisma, type Farm } from './harvest-farm';

jest.setTimeout(120_000);
afterAll(cleanUpFarms);

/** A farm with an owner and nothing else, called `name`. */
async function emptyFarm(suffix: string, name: string): Promise<Farm> {
    const farm = await makeFarm(suffix);
    await prisma.item.deleteMany({ where: { tenantId: farm.tenantId } });
    await prisma.tenant.update({ where: { id: farm.tenantId }, data: { name } });
    return farm;
}

/** The trace as a browser gets it. */
const sent = (t: Awaited<ReturnType<typeof traceLot>>) => JSON.parse(JSON.stringify(t)) as TraceLotResult;

const lotsOf = (farm: Farm) => prisma.inventoryLot.count({ where: { tenantId: farm.tenantId } });

describeFn('the trace user test’s sample lots', () => {
    test('refuses a farm not named as a test farm, and one that already holds products', async () => {
        const real = await emptyFarm('real', 'ЗК Победа');
        await expect(seedTraceUserTest(prisma, real.slug)).rejects.toThrow(/must start with «ТЕСТ»/);
        const used = await emptyFarm('used', 'ТЕСТ Стопанство');
        await makeInputLot(used, 'OWN');
        await expect(seedTraceUserTest(prisma, used.slug)).rejects.toThrow(/already has products or lots/);
        expect([await lotsOf(real), await lotsOf(used)]).toEqual([0, 1]);
    });

    test('each task’s lot answers what the sheet says', async () => {
        await importUnits(prisma);
        const farm = await emptyFarm('usertest', 'ТЕСТ Стопанство за проверка');
        const lots = await seedTraceUserTest(prisma, farm.slug);
        const trace = (code: string) => traceLot(ctxOf(farm), lots[code]);
        const codes = (nodes: { lotCode: string }[]) => nodes.map((n) => n.lotCode).sort();

        // Task 1: three lots, and a field still to be checked.
        const t1 = await trace(TEST_LOTS.fertiliser);
        expect(codes(t1.descendants)).toEqual([TEST_LOTS.harvestA, TEST_LOTS.harvestB, TEST_LOTS.blend].sort());
        expect(t1.completeness.downstream.status).toBe('COMPLETE');
        expect(t1.unharvestedUses.map((u) => [u.field.name, u.harvestedSince])).toEqual([[TEST_FIELDS.open, false]]);

        // Task 2: no inputs listed, because none can be known.
        const t2 = await trace(TEST_LOTS.harvestNoField);
        expect(t2.ancestors).toEqual([]);
        expect(harvestsWithoutField(sent(t2))).toEqual([TEST_LOTS.harvestNoField]);

        // Task 3, read on task 1's page: one path, and the harvest it does not name.
        const blend = t1.descendants.find((d) => d.lotCode === TEST_LOTS.blend)!;
        const onPath = blend.witness!.lotIds.map((id) => [t1.root, ...t1.descendants].find((n) => n.id === id)!.lotCode);
        const beside = otherLinksByLot(sent(t1)).get(blend.id)!;
        const besideCodes = beside.map((l) => t1.descendants.find((d) => d.id === l.otherLotId)!.lotCode);
        expect(onPath).toHaveLength(3);
        expect([onPath[1], ...besideCodes].sort()).toEqual([TEST_LOTS.harvestA, TEST_LOTS.harvestB].sort());

        // Task 4: the last lot is not listed, and the page says the list is cut.
        const t4 = await trace(TEST_LOTS.chainFirst);
        expect(codes(t4.descendants).at(-1)).toBe(chainCode(12));
        expect(t4.completeness.downstream).toEqual({ status: 'TRUNCATED', reasons: ['DEPTH'] });
        expect(await prisma.inventoryLot.count({ where: { tenantId: farm.tenantId, lotCode: chainCode(13) } })).toBe(1);
    });
});
