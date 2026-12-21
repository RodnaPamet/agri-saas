/**
 * A journal entry may name an operation line of its OWN farm and no other.
 *
 * `LogEntry.operationParcelId` has a single-column foreign key, so the database
 * accepts any line that exists; the usecase is what asks whose it is.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { recordFarmActivity } from '@/app-layer/usecases/farm-activity';
import { createLogEntry, updateLogEntry } from '@/app-layer/usecases/journal';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `jop-${randomUUID().slice(0, 8)}`;

interface Farm {
    tenantId: string;
    lineId: string;
    ctx: ReturnType<typeof makeRequestContext>;
}
let userId = '';
let mine: Farm;
let theirs: Farm;

/** A farm with one block, one parcel and one recorded activity on it. */
async function farm(label: string): Promise<Farm> {
    const slug = `${TAG}-${label}`;
    const tenantId = (await prisma.tenant.create({ data: { name: slug, slug } })).id;
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    const locationId = (await prisma.location.create({ data: { tenantId, name: slug } })).id;
    const parcelId = (await prisma.parcel.create({
        data: { tenantId, locationId, name: slug, areaHa: 3 },
    })).id;
    const ctx = makeRequestContext('OWNER', { userId, tenantId, tenantSlug: slug });
    const occurredOn = new Date(Date.now() - 2 * 86_400_000).toISOString().slice(0, 10);
    await recordFarmActivity(ctx, { kind: 'HARVEST', occurredOn, parcelIds: [parcelId] }, `${slug}-h`);
    const line = await prisma.operationParcel.findFirstOrThrow({ where: { tenantId } });
    return { tenantId, lineId: line.id, ctx };
}

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    const email = `${TAG}@ag.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    mine = await farm('mine');
    theirs = await farm('theirs');
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    for (const f of [mine, theirs]) {
        for (const t of ['LogQuantity', 'LogEntry', 'OperationParcel', 'TaskLink', 'Task', 'TreatmentGroup', 'Parcel', 'Location']) {
            await prisma.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, f?.tenantId).catch(() => {});
        }
    }
    await prisma.$disconnect();
});

describeFn('LogEntry.operationParcelId', () => {
    const refused = { status: 400, code: 'INVALID_OPERATION_PARCEL' };

    it('another farm\'s line is refused on create and on edit; one\'s own is stored', async () => {
        await expect(
            createLogEntry(mine.ctx, { type: 'OBSERVATION', title: 'x', operationParcelId: theirs.lineId }),
        ).rejects.toMatchObject(refused);

        // Control: the same write with the farm's own line.
        const entry = await createLogEntry(mine.ctx, {
            type: 'OBSERVATION',
            title: 'x',
            operationParcelId: mine.lineId,
        });
        const stored = () => prisma.logEntry.findUniqueOrThrow({ where: { id: entry.id } });
        expect((await stored()).operationParcelId).toBe(mine.lineId);

        await expect(
            updateLogEntry(mine.ctx, entry.id, { operationParcelId: theirs.lineId }),
        ).rejects.toMatchObject(refused);
        expect((await stored()).operationParcelId).toBe(mine.lineId);

        await updateLogEntry(mine.ctx, entry.id, { operationParcelId: null });
        expect((await stored()).operationParcelId).toBeNull();
    });
});
