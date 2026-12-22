/**
 * Generating a crop plan creates each stage task ONCE: on a second run of a
 * plan too large for one page of links, and when two runs overlap.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { createCropPlan, generatePlantings } from '@/app-layer/usecases/crop-planning';

const globalPrisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: DB_URL }),
});
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `cponce-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;

let USER_ID = '';
let SEASON_ID = '';
let CROP_TYPE_ID = '';
let VARIETY_ID = '';

function ctx() {
    return makeRequestContext(Role.ADMIN, { userId: USER_ID, tenantId: TENANT_ID, tenantSlug: TAG });
}

/** All PLANTING task links for the plan's plantings — the auto tasks. */
async function plantingLinkCount(cropPlanId: string): Promise<number> {
    const plantings = await globalPrisma.planting.findMany({
        where: { tenantId: TENANT_ID, cropPlanId },
        select: { id: true },
    });
    return globalPrisma.taskLink.count({
        where: {
            tenantId: TENANT_ID,
            entityType: 'PLANTING',
            entityId: { in: plantings.map((p) => p.id) },
        },
    });
}

async function seed() {
    await globalPrisma.tenant.upsert({
        where: { id: TENANT_ID },
        update: {},
        create: { id: TENANT_ID, name: `t ${TAG}`, slug: TAG },
    });
    const email = `${TAG}@example.test`;
    const user = await globalPrisma.user.create({
        data: { email, emailHash: hashForLookup(email) },
    });
    USER_ID = user.id;
    await globalPrisma.tenantMembership.create({
        data: {
            tenantId: TENANT_ID,
            userId: USER_ID,
            role: Role.ADMIN,
            status: MembershipStatus.ACTIVE,
        },
    });

    const season = await globalPrisma.season.create({
        data: {
            tenantId: TENANT_ID,
            name: 'Once season',
            startDate: new Date('2026-03-01T00:00:00Z'),
            endDate: new Date('2026-10-01T00:00:00Z'),
        },
    });
    SEASON_ID = season.id;
    const cropType = await globalPrisma.cropType.create({
        data: { tenantId: TENANT_ID, name: 'Radish' },
    });
    CROP_TYPE_ID = cropType.id;
    // Transplanted, so a planting has all three stages.
    const variety = await globalPrisma.cropVariety.create({
        data: {
            tenantId: TENANT_ID,
            cropTypeId: CROP_TYPE_ID,
            name: 'Cherry Belle',
            defaultMethod: 'TRANSPLANT',
            daysToTransplant: 14,
            daysToMaturity: 28,
            harvestWindowDays: 10,
        },
    });
    VARIETY_ID = variety.id;
}

async function teardown() {
    // Children → parents. Scoped to this suite's tagged tenant so the
    // cleanup is parallel-safe.
    await globalPrisma.logPlanting.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.logEntry.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.taskLink.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.task.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.taskKeySequence.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.notification.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.planting.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.cropPlan.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.cropVariety.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.cropType.deleteMany({ where: { tenantId: TENANT_ID } });
    await globalPrisma.season.deleteMany({ where: { tenantId: TENANT_ID } });
    // AuditLog carries a hash-chain trigger — disable FK/trigger replication
    // for the scoped delete (same pattern as the other usecase suites).
    await globalPrisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
        await tx.$executeRawUnsafe(`DELETE FROM "AuditLog" WHERE "tenantId" = $1`, TENANT_ID);
    });
    await globalPrisma.tenantMembership.deleteMany({ where: { tenantId: TENANT_ID } });
    if (USER_ID) await globalPrisma.user.deleteMany({ where: { id: USER_ID } });
    await globalPrisma.tenant.deleteMany({ where: { id: TENANT_ID } });
}

describeFn('crop plan generate creates each task once (DB)', () => {
    beforeAll(async () => {
        await globalPrisma.$connect();
        await seed();
    });
    afterAll(async () => {
        await teardown();
        await globalPrisma.$disconnect();
    });

    const makePlan = (name: string, successions: number) =>
        createCropPlan(ctx(), {
            seasonId: SEASON_ID,
            cropTypeId: CROP_TYPE_ID,
            cropVarietyId: VARIETY_ID,
            name,
            method: 'TRANSPLANT',
            firstSowDate: '2026-04-01T00:00:00Z',
            successions,
            intervalDays: 1,
            plantsPerSuccession: 10,
        });

    it('a second run of a 250-succession transplanted plan creates no task', async () => {
        const plan = await makePlan('Large', 250);
        const first = await generatePlantings(ctx(), plan.id);
        // The control: three stages each, so well past 500 links.
        expect(first.tasksCreated).toBe(750);
        expect(await plantingLinkCount(plan.id)).toBe(750);

        const second = await generatePlantings(ctx(), plan.id);
        expect(second.tasksCreated).toBe(0);
        expect(await plantingLinkCount(plan.id)).toBe(750);

        // Keys are the shared TSK-N counter: unique, and it moved with them.
        const tasks = await globalPrisma.task.findMany({
            where: { tenantId: TENANT_ID, metadataJson: { path: ['cropPlanId'], equals: plan.id } },
            select: { key: true, type: true, dueAt: true, createdByUserId: true },
        });
        expect(new Set(tasks.map((t) => t.key)).size).toBe(750);
        expect(tasks.every((t) => t.type === 'FARM_TASK' && t.dueAt && t.createdByUserId === USER_ID)).toBe(true);
        const seq = await globalPrisma.taskKeySequence.findUniqueOrThrow({ where: { tenantId: TENANT_ID } });
        expect(seq.lastValue).toBe(750);
        // One creation record per task, as when they were created one by one.
        expect(
            await globalPrisma.auditLog.count({ where: { tenantId: TENANT_ID, action: 'TASK_CREATED' } }),
        ).toBe(750);
    }, 180_000);

    it('overlapping runs of one plan share the work instead of repeating it', async () => {
        const plan = await makePlan('Overlap', 30);
        const runs = await Promise.all([
            generatePlantings(ctx(), plan.id),
            generatePlantings(ctx(), plan.id),
            generatePlantings(ctx(), plan.id),
        ]);
        expect(runs.reduce((n, r) => n + r.tasksCreated, 0)).toBe(90);
        expect(await plantingLinkCount(plan.id)).toBe(90);
    }, 60_000);
});
