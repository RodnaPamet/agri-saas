/**
 * A record deleted since its first send still holds its `Idempotency-Key`. A
 * re-send under that key is answered with the record it once created: it
 * neither fails on the unique index nor brings the record back.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { createContract, deleteContract } from '@/app-layer/usecases/contract';
import {
    createCostEntry,
    createCostEntryBatch,
    deleteCostEntry,
} from '@/app-layer/usecases/cost-entry';
import { createYieldRecord, deleteYieldRecord } from '@/app-layer/usecases/yield-record';
import { createParcelWeedObservation, deleteParcelWeedObservation } from '@/app-layer/usecases/parcel-history';
import { createFarmTask } from '@/app-layer/usecases/farm-task';
import { createFieldOperation } from '@/app-layer/usecases/field-operation';
import { deleteTask } from '@/app-layer/usecases/task';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `rad-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;
let userId = '';
let locationId = '';
let parcelId = '';

const ctx = () => makeRequestContext('OWNER', { userId, tenantId: TENANT_ID, tenantSlug: TAG });

const cost = { category: 'FUEL' as const, amount: 10, currency: 'EUR', incurredOn: '2026-09-22' };

const KINDS: {
    name: string;
    create: (key: string) => Promise<string>;
    remove: (id: string) => Promise<unknown>;
    stored: (key: string) => Promise<{ id: string; deletedAt: Date | null }[]>;
}[] = [
    {
        name: 'a contract',
        create: async (key) =>
            (await createContract(ctx(), { counterparty: 'Синт ЕООД', commodity: 'wheat' }, key)).id,
        remove: (id) => deleteContract(ctx(), id),
        stored: (clientMutationId) => prisma.contract.findMany({ where: { tenantId: TENANT_ID, clientMutationId } }),
    },
    {
        name: 'a cost',
        create: async (key) => (await createCostEntry(ctx(), cost, key)).id,
        remove: (id) => deleteCostEntry(ctx(), id),
        stored: (clientMutationId) => prisma.costEntry.findMany({ where: { tenantId: TENANT_ID, clientMutationId } }),
    },
    {
        name: 'one line of a sheet of costs',
        create: async (key) =>
            (await createCostEntryBatch(ctx(), { lines: [cost, { ...cost, amount: 20 }] }, key)).lines[0].id,
        remove: (id) => deleteCostEntry(ctx(), id),
        stored: (key) =>
            prisma.costEntry.findMany({ where: { tenantId: TENANT_ID, clientMutationId: `${key}:0` } }),
    },
    {
        name: 'a yield',
        create: async (key) =>
            (await createYieldRecord(ctx(), { harvestedAt: '2026-09-22', grossTonnes: 5, areaHa: 1 }, key)).id,
        remove: (id) => deleteYieldRecord(ctx(), id),
        stored: (clientMutationId) => prisma.yieldRecord.findMany({ where: { tenantId: TENANT_ID, clientMutationId } }),
    },
    {
        name: 'a weed observation',
        create: async (key) =>
            (await createParcelWeedObservation(ctx(), { parcelId, observedAt: new Date('2026-05-01'), weeds: ['Щир'] }, undefined, key)).id,
        remove: (id) => deleteParcelWeedObservation(ctx(), id),
        stored: (clientMutationId) =>
            prisma.parcelWeedObservation.findMany({ where: { tenantId: TENANT_ID, clientMutationId } }),
    },
    {
        name: 'a farm task',
        create: async (key) =>
            (await createFarmTask(ctx(), { title: 'Поправка на ограда', farmTaskType: 'OTHER' }, key)).id,
        remove: (id) => deleteTask(ctx(), id),
        stored: (clientMutationId) => prisma.task.findMany({ where: { tenantId: TENANT_ID, clientMutationId } }),
    },
    {
        name: 'a field operation',
        create: async (key) =>
            (await createFieldOperation(
                ctx(),
                locationId,
                { assigneeUserId: userId, parcelIds: [parcelId], operationType: 'CULTIVATE' },
                key,
            )).taskId,
        remove: (id) => deleteTask(ctx(), id),
        stored: (clientMutationId) => prisma.task.findMany({ where: { tenantId: TENANT_ID, clientMutationId } }),
    },
];

describeFn('a re-send of a record that was deleted since (DB)', () => {
    beforeAll(async () => {
        await prisma.$connect();
        await prisma.tenant.create({ data: { id: TENANT_ID, name: TENANT_ID, slug: TAG } });
        const email = `${TAG}@example.test`;
        userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
        await prisma.tenantMembership.create({
            data: { tenantId: TENANT_ID, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
        });
        locationId = (await prisma.location.create({ data: { tenantId: TENANT_ID, name: `Блок ${TAG}` } })).id;
        parcelId = (await prisma.parcel.create({
            data: { tenantId: TENANT_ID, locationId, name: 'Парцел 1', areaHa: 1 },
        })).id;
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it.each(KINDS)('$name', async ({ create, remove, stored }) => {
        const key = `k-${randomUUID()}`;
        const id = await create(key);
        // The control: before the deletion the key already answers with it.
        expect(await create(key)).toBe(id);

        await remove(id);
        expect(await create(key)).toBe(id);
        expect(await stored(key)).toEqual([
            expect.objectContaining({ id, deletedAt: expect.any(Date) }),
        ]);

        // And a new key still records a new one.
        expect(await create(`k-${randomUUID()}`)).not.toBe(id);
    });
});
