/**
 * The REAL unit rows, for a fixture whose spray has to move stock.
 *
 * `Unit` is a global catalogue and `Unit.key` is the identity every conversion
 * reads. A fixture that invents a key (`<tag>-l-ha`) has a unit nothing can
 * convert, and `recordInputApplication` does not take stock off a lot on a
 * guess: such a line ends as `unit_mismatch` with no CONSUMPTION, which is
 * right for the product and useless for a test about the CONSUMPTION.
 *
 * Upserted from the same seed list production uses, so it works whether or not
 * the test database was seeded. The rows are SHARED between suites: a suite
 * must not delete them in its teardown.
 */
import type { PrismaClient } from '@prisma/client';
import { UNIT_SEEDS } from '../../scripts/import-units';

export async function catalogUnitId(prisma: Pick<PrismaClient, 'unit'>, key: string): Promise<string> {
    const seed = UNIT_SEEDS.find((u) => u.key === key);
    if (!seed) throw new Error(`'${key}' is not in the unit catalogue`);
    const unit = await prisma.unit.upsert({
        where: { key },
        update: {},
        create: { ...seed },
        select: { id: true },
    });
    return unit.id;
}
