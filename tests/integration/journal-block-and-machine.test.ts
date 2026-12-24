/**
 * A journal entry can name the blocks and machines it is about.
 *
 * Both links were built with a `tenantId` that Prisma refuses at run time, so
 * no such entry could be saved, while the unit test over a fake client passed.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { randomUUID } from 'crypto';

import { purgeSoftDeletedOlderThan } from '@/app-layer/jobs/data-lifecycle';
import { createLogEntry, updateLogEntry } from '@/app-layer/usecases/journal';
import { hashForLookup } from '@/lib/security/encryption';

import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE, DB_URL } from './db-helper';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `jbm-${randomUUID().slice(0, 8)}`;
let ctx: ReturnType<typeof makeRequestContext>;
let blocks: string[] = [];
let machine = '';

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@ag.test`;
    const userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    const tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    ctx = makeRequestContext('OWNER', { userId, tenantId, tenantSlug: TAG });
    const block = async (name: string) => (await prisma.location.create({ data: { tenantId, name } })).id;
    blocks = [await block('Северен'), await block('Южен')];
    machine = (await prisma.asset.create({ data: { tenantId, name: 'Трактор', type: 'TRACTOR' } })).id;
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    for (const t of ['TaskAsset', 'Task', 'LogLocation', 'LogEquipment', 'LogEntry', 'Asset', 'Location']) {
        await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, ctx?.tenantId).catch(() => {});
    }
    await prisma.$disconnect();
});

describeFn('the blocks and machines of a journal entry', () => {
    const links = async (logEntryId: string) => ({
        blocks: (await prisma.logLocation.findMany({ where: { logEntryId, tenantId: ctx.tenantId } })).map((l) => l.locationId),
        machines: (await prisma.logEquipment.findMany({ where: { logEntryId, tenantId: ctx.tenantId } })).map((l) => l.assetId),
    });

    it('are saved with a new entry, replaced by an edit and cleared by an empty list', async () => {
        const { id } = await createLogEntry(ctx, {
            type: 'OBSERVATION', title: 'x', locationIds: [blocks[0]!], equipmentIds: [machine],
        });
        expect(await links(id)).toEqual({ blocks: [blocks[0]], machines: [machine] });

        await updateLogEntry(ctx, id, { locationIds: [blocks[1]!], equipmentIds: [machine] });
        expect(await links(id)).toEqual({ blocks: [blocks[1]], machines: [machine] });

        await updateLogEntry(ctx, id, { locationIds: [], equipmentIds: [] });
        expect(await links(id)).toEqual({ blocks: [], machines: [] });
    });

    it('a deleted machine stays on its entry, which can still be edited, and never stops the cleanup', async () => {
        const { tenantId } = ctx;
        const old = (name: string) => prisma.asset.create({
            data: { tenantId, name, type: 'TRACTOR' },
        }).then((a) => a.id);
        const [used, unused] = [await old('Стар'), await old('Неизползван')];
        const { id } = await createLogEntry(ctx, { type: 'OBSERVATION', title: 'x', equipmentIds: [used] });
        await prisma.$executeRaw`
            UPDATE "Asset" SET "deletedAt" = ${new Date(Date.now() - 100 * 86_400_000)} WHERE "id" IN (${used}, ${unused})`;

        await updateLogEntry(ctx, id, { title: 'y', equipmentIds: [used, machine] });
        expect((await links(id)).machines.sort()).toEqual([used, machine].sort());
        // It cannot be put on an entry that does not have it.
        await expect(createLogEntry(ctx, { type: 'OBSERVATION', title: 'z', equipmentIds: [used] }))
            .rejects.toMatchObject({ code: 'INVALID_EQUIPMENT' });

        const task = await prisma.task.create({
            data: { tenantId, title: 'x', type: 'FIELD_OPERATION', createdByUserId: ctx.userId, deletedAt: new Date(Date.now() - 100 * 86_400_000) },
        });
        await prisma.taskAsset.create({ data: { tenantId, taskId: task.id, assetId: machine } });

        const results = await purgeSoftDeletedOlderThan({ tenantId });
        expect(results.find((r) => r.model === 'Asset')).toMatchObject({ purged: 1, stillReferenced: 1 });
        // The models after it were reached, and a task goes with its machine links.
        expect(results.find((r) => r.model === 'Task')).toMatchObject({ purged: 1, stillReferenced: 0 });
        const left = await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Asset" WHERE "id" IN (${used}, ${unused})`;
        expect(left).toEqual([{ id: used }]);
    });
});
