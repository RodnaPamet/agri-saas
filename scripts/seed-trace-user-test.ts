/**
 * Sample lots for the lot trace user test (docs/reasoning/trace-user-test.md).
 *
 *   npm run import:units                                   # once, on a fresh database
 *   npx tsx scripts/seed-trace-user-test.ts --farm <slug>
 *
 * SYNTHETIC. Every name starts with «ТЕСТ». It writes only into a farm whose own
 * name starts with «ТЕСТ» and which holds no products and no lots, so it cannot
 * mix with a real farm's stock. Never run it against production.
 *
 * Everything but the outline-less fields goes through the product's own
 * usecases, so the testers read what a farm would get. It prints the address of
 * each task's trace page. `tests/integration/trace-user-test-seed.test.ts`
 * holds the answer sheet to what these lots really give.
 *
 * One lot for each task, each with a way to read «all clear» wrongly:
 *   1. an input lot used on a field nobody has harvested yet;
 *   2. a harvest recorded with no field, so its inputs are not known;
 *   3. a blend of two harvests whose path names only one of them;
 *   4. a chain longer than the trace follows, so the list is cut.
 */
import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import type { RequestContext } from '@/app-layer/types';
import { getPermissionsForRole } from '@/lib/permissions';
import { createLocation } from '@/app-layer/usecases/location';
import { createItem } from '@/app-layer/usecases/catalog';
import { createLot } from '@/app-layer/usecases/inventory';
import { createFieldOperation, markOperationParcel } from '@/app-layer/usecases/field-operation';
import { createLogEntry } from '@/app-layer/usecases/journal';
import { blendLots } from '@/app-layer/usecases/grain-blend';
import { TRACE_MAX_DEPTH } from '@/lib/inventory/trace-walk';

export const TEST_PREFIX = 'ТЕСТ';

export const TEST_LOTS = {
    fertiliser: 'ТЕСТ-ТОР-1',
    harvestA: 'ТЕСТ-ЖЪТВА-А',
    harvestB: 'ТЕСТ-ЖЪТВА-Б',
    harvestNoField: 'ТЕСТ-ЖЪТВА-В',
    blend: 'ТЕСТ-СМЕС-1',
    chainFirst: 'ТЕСТ-ВЕРИГА-00',
} as const;

export const TEST_FIELDS = { a: 'ТЕСТ Поле А', b: 'ТЕСТ Поле Б', open: 'ТЕСТ Поле Г' } as const;

/** One step more than the trace follows, so the last lot is never listed. */
const CHAIN_STEPS = TRACE_MAX_DEPTH + 1;
export const chainCode = (step: number) => `ТЕСТ-ВЕРИГА-${String(step).padStart(2, '0')}`;

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);

export async function seedTraceUserTest(prisma: PrismaClient, slug: string): Promise<Record<string, string>> {
    const farm = await prisma.tenant.findUnique({ where: { slug }, select: { id: true, name: true, slug: true, deletedAt: true } });
    if (!farm || farm.deletedAt) throw new Error(`No farm with the address «${slug}».`);
    if (!farm.name.startsWith(TEST_PREFIX)) {
        throw new Error(`Refused: the farm's name must start with «${TEST_PREFIX}», so this is never a real farm.`);
    }
    const [items, lots] = await Promise.all([
        prisma.item.count({ where: { tenantId: farm.id } }),
        prisma.inventoryLot.count({ where: { tenantId: farm.id } }),
    ]);
    if (items + lots > 0) throw new Error('Refused: this farm already has products or lots. Use a new empty test farm.');
    const owner = await prisma.tenantMembership.findFirst({
        where: { tenantId: farm.id, role: 'OWNER', status: 'ACTIVE' },
        select: { userId: true },
    });
    if (!owner) throw new Error('The farm has no active owner to record the work as.');
    const units = await prisma.unit.findMany({ where: { key: { in: ['kg', 'kg-per-dca'] } }, select: { id: true, key: true } });
    const unitId = (key: string) => {
        const unit = units.find((u) => u.key === key);
        if (!unit) throw new Error(`Unit «${key}» is missing. Run: npm run import:units`);
        return unit.id;
    };

    const ctx: RequestContext = {
        requestId: randomUUID(),
        userId: owner.userId,
        tenantId: farm.id,
        tenantSlug: farm.slug,
        role: 'OWNER',
        permissions: { canRead: true, canWrite: true, canAdmin: true, canAudit: false, canExport: true },
        appPermissions: getPermissionsForRole('OWNER'),
    };
    const lotIdOf = async (lotCode: string) =>
        (await prisma.inventoryLot.findFirstOrThrow({ where: { tenantId: farm.id, lotCode }, select: { id: true } })).id;

    const block = await createLocation(ctx, { name: 'ТЕСТ Блок' });
    // No outline: `createParcel` needs one, and the trace reads none.
    const field = async (name: string) =>
        (await prisma.parcel.create({ data: { tenantId: farm.id, locationId: block.id, name, areaHa: 10 }, select: { id: true } })).id;
    const fields = { a: await field(TEST_FIELDS.a), b: await field(TEST_FIELDS.b), open: await field(TEST_FIELDS.open) };

    const fertiliser = await createItem(ctx, { name: 'ТЕСТ Тор', category: 'FERTILIZER', defaultUnitId: unitId('kg') });
    const wheat = await createItem(ctx, { name: 'ТЕСТ Пшеница', category: 'HARVESTED_PRODUCE', defaultUnitId: unitId('kg') });
    await createLot(ctx, { itemId: fertiliser.id, lotCode: TEST_LOTS.fertiliser, initialQuantity: 100_000 });

    const spread = async (parcelId: string, at: Date) => {
        const job = await createFieldOperation(ctx, block.id, {
            assigneeUserId: ctx.userId,
            parcelIds: [parcelId],
            fertilizerItemId: fertiliser.id,
            fertilizerDoseValue: 10,
            fertilizerDoseUnitId: unitId('kg-per-dca'),
        });
        const line = await prisma.operationParcel.findFirstOrThrow({ where: { taskId: job.taskId }, select: { id: true } });
        await markOperationParcel(ctx, job.taskId, line.id, 'DONE', null, undefined, { occurredAt: at });
    };
    const harvest = async (lotCode: string, at: Date, parcelId?: string) => {
        await createLogEntry(ctx, {
            type: 'HARVEST',
            title: `ТЕСТ Жътва ${lotCode}`,
            occurredAt: at.toISOString(),
            harvest: { itemId: wheat.id, quantity: 50_000, lotCode, ...(parcelId ? { parcelId } : {}) },
        });
        return lotIdOf(lotCode);
    };

    // Task 1: spread on three fields, two of them harvested since.
    await spread(fields.a, daysAgo(200));
    await spread(fields.b, daysAgo(199));
    await spread(fields.open, daysAgo(30));
    const harvestA = await harvest(TEST_LOTS.harvestA, daysAgo(90), fields.a);
    const harvestB = await harvest(TEST_LOTS.harvestB, daysAgo(89), fields.b);
    // Task 2: a harvest that names no field.
    const harvestNoField = await harvest(TEST_LOTS.harvestNoField, daysAgo(88));
    // Task 3: both harvests in one blend.
    const blend = await blendLots(ctx, {
        outputItemId: wheat.id,
        outputLotCode: TEST_LOTS.blend,
        sourceLots: [{ lotId: harvestA, quantity: 10_000 }, { lotId: harvestB, quantity: 10_000 }],
    });
    // Task 4: grain moved on, lot after lot, past the last step the trace follows.
    let previous = (await createLot(ctx, { itemId: wheat.id, lotCode: TEST_LOTS.chainFirst, initialQuantity: 1_000 })).id;
    const chainFirst = previous;
    for (let step = 1; step <= CHAIN_STEPS; step++) {
        const next = await blendLots(ctx, {
            outputItemId: wheat.id,
            outputLotCode: chainCode(step),
            sourceLots: [{ lotId: previous, quantity: 1_000 }],
        });
        previous = next.outputLotId;
    }

    return {
        [TEST_LOTS.fertiliser]: await lotIdOf(TEST_LOTS.fertiliser),
        [TEST_LOTS.harvestNoField]: harvestNoField,
        [TEST_LOTS.blend]: blend.outputLotId,
        [TEST_LOTS.chainFirst]: chainFirst,
    };
}

async function main(): Promise<void> {
    const at = process.argv.indexOf('--farm');
    const slug = at > 0 ? process.argv[at + 1] : undefined;
    if (!slug) throw new Error('Usage: npx tsx scripts/seed-trace-user-test.ts --farm <slug of a test farm>');
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? '' }) });
    try {
        const lots = await seedTraceUserTest(prisma, slug);
        console.log('Trace pages for the test:');
        for (const [code, id] of Object.entries(lots)) console.log(`  ${code}: /t/${slug}/inventory/lots/${id}/trace`);
    } finally {
        await prisma.$disconnect();
    }
}

if (require.main === module) {
    main().then(
        () => process.exit(0), // the job queue keeps a Redis connection open
        (err: unknown) => {
            console.error(err instanceof Error ? err.message : err);
            process.exit(1);
        },
    );
}
