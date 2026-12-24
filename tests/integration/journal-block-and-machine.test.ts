/**
 * A journal entry can name the blocks and machines it is about.
 *
 * Both links were built with a `tenantId` that Prisma refuses at run time, so
 * no such entry could be saved, while the unit test over a fake client passed.
 */
import { PrismaPg } from '@prisma/adapter-pg';
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { randomUUID } from 'crypto';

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
    for (const t of ['LogLocation', 'LogEquipment', 'LogEntry', 'Asset', 'Location']) {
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
});
