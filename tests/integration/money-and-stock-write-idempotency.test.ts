/**
 * A re-send of a payment, a delivery, a contract, a lot, a stock movement or a
 * blend records nothing new when it carries the first send's `Idempotency-Key`.
 *
 * Executed against a real database: the guarantee is a lock, a lookup and a
 * unique index together, and a structural test would pass with any one missing.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { recordLeasePayment, deleteLeasePayment } from '@/app-layer/usecases/lease-payment';
import { createGrainDelivery } from '@/app-layer/usecases/grain-delivery';
import { createContract } from '@/app-layer/usecases/contract';
import { createLot, receiveStock, adjustStock } from '@/app-layer/usecases/inventory';
import { blendLots } from '@/app-layer/usecases/grain-blend';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `msi-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;
const newKey = () => `k-${randomUUID()}`;
let userId = '';
let itemId = '';
let leaseA = '';
let leaseB = '';

const ctx = () => makeRequestContext('OWNER', { userId, tenantId: TENANT_ID, tenantSlug: TAG });
const onHand = async (id: string) =>
    Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id } })).quantityOnHand);
const newLot = async (quantity: number) =>
    (await createLot(ctx(), { itemId, lotCode: `L-${randomUUID().slice(0, 8)}`, initialQuantity: quantity })).id;

describeFn('money and stock writes are recorded once per Idempotency-Key', () => {
    beforeAll(async () => {
        await prisma.$connect();
        await prisma.tenant.create({ data: { id: TENANT_ID, name: TENANT_ID, slug: TAG } });
        const email = `${TAG}@example.test`;
        userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
        await prisma.tenantMembership.create({
            data: { tenantId: TENANT_ID, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
        });
        const unit = await prisma.unit.upsert({
            where: { key: 'kg' },
            update: {},
            create: { key: 'kg', symbol: 'kg', name: 'Kilogram', measure: 'WEIGHT' },
        });
        itemId = (await prisma.item.create({
            data: { tenantId: TENANT_ID, name: 'Синтетична пшеница', category: 'HARVESTED_PRODUCE', defaultUnitId: unit.id },
        })).id;
        const location = await prisma.location.create({ data: { tenantId: TENANT_ID, name: `Блок ${TAG}` } });
        const parcel = await prisma.parcel.create({
            data: { tenantId: TENANT_ID, locationId: location.id, name: 'Парцел 1', areaHa: 1 },
        });
        const lease = () => prisma.parcelLease.create({
            data: {
                tenantId: TENANT_ID, parcelId: parcel.id, lessorName: 'Синт ЕООД', kind: 'ARENDA',
                startDate: new Date('2026-01-01'), endDate: new Date('2027-12-31'), rentAmount: 50, rentUnit: '€/дка',
            },
        });
        leaseA = (await lease()).id;
        leaseB = (await lease()).id;
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('a rent payment', async () => {
        const key = newKey();
        const input = { seasonYear: 2026, amountPaid: 500 };
        const [a, b] = await Promise.all([
            recordLeasePayment(ctx(), leaseA, input, key),
            recordLeasePayment(ctx(), leaseA, input, key),
        ]);
        expect(b.id).toBe(a.id);
        expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
        expect(await prisma.leasePayment.count({ where: { tenantId: TENANT_ID } })).toBe(1);

        // Another lease is another payment, so the key is refused, not answered.
        await expect(recordLeasePayment(ctx(), leaseB, input, key)).rejects.toMatchObject({ code: 'P2002' });
        // Removed since: a late re-send does not bring it back.
        await deleteLeasePayment(ctx(), a.id);
        await recordLeasePayment(ctx(), leaseA, input, key);
        expect(await prisma.leasePayment.count({ where: { tenantId: TENANT_ID, deletedAt: null } })).toBe(0);

        // CONTROL: without a key every call is its own payment.
        await recordLeasePayment(ctx(), leaseA, input);
        await recordLeasePayment(ctx(), leaseA, input);
        expect(await prisma.leasePayment.count({ where: { tenantId: TENANT_ID, deletedAt: null } })).toBe(2);
    });

    it('a contract and a delivery against it', async () => {
        const contractKey = newKey();
        const input = { counterparty: 'Синт Купувач', status: 'ACTIVE' as const, type: 'SALE' as const, volumeTonnes: 100 };
        const first = await createContract(ctx(), input, contractKey);
        expect((await createContract(ctx(), input, contractKey)).id).toBe(first.id);
        expect((await createContract(ctx(), input)).id).not.toBe(first.id);

        const key = newKey();
        const delivery = { contractId: first.id, tonnes: 25, deliveredAt: '2026-08-01T00:00:00.000Z' };
        const [a, b] = await Promise.all([
            createGrainDelivery(ctx(), delivery, key),
            createGrainDelivery(ctx(), delivery, key),
        ]);
        expect(b.id).toBe(a.id);
        expect(await prisma.grainDelivery.count({ where: { tenantId: TENANT_ID } })).toBe(1);
        await createGrainDelivery(ctx(), delivery);
        expect(await prisma.grainDelivery.count({ where: { tenantId: TENANT_ID } })).toBe(2);
    });

    it('a lot, a receipt and an adjustment', async () => {
        const lotKey = newKey();
        const input = { itemId, lotCode: `L-${TAG}`, initialQuantity: 10 };
        const lot = await createLot(ctx(), input, lotKey);
        expect(await createLot(ctx(), input, lotKey)).toEqual(lot);
        expect(await onHand(lot.id)).toBe(10);

        const key = newKey();
        const received = await receiveStock(ctx(), lot.id, 5, key);
        expect(await receiveStock(ctx(), lot.id, 5, key)).toEqual(received);
        expect(await onHand(lot.id)).toBe(15);

        // The whole balance: a second application would be refused, not ignored.
        await adjustStock(ctx(), lot.id, -15, 'Опис', key);
        await adjustStock(ctx(), lot.id, -15, 'Опис', key);
        expect(await onHand(lot.id)).toBe(0);
        expect(await prisma.auditLog.count({
            where: { tenantId: TENANT_ID, entityId: lot.id, action: { in: ['STOCK_RECEIVED', 'STOCK_ADJUSTED'] } },
        })).toBe(2);

        // The same key on another lot is another movement.
        const other = await newLot(1);
        await receiveStock(ctx(), other, 5, key);
        expect(await onHand(other)).toBe(6);
        await receiveStock(ctx(), other, 5);
        expect(await onHand(other)).toBe(11);
    });

    it('a blend of whole lots, sent twice together', async () => {
        const [one, two] = [await newLot(30), await newLot(70)];
        const key = newKey();
        const input = {
            sourceLots: [{ lotId: one, quantity: 30 }, { lotId: two, quantity: 70 }],
            outputItemId: itemId,
            qualityAttributes: { moisture: 13 },
        };
        const [a, b] = await Promise.all([blendLots(ctx(), input, key), blendLots(ctx(), input, key)]);
        expect(b).toEqual(a);
        expect(a).toMatchObject({ blendedQuantity: 100, sourceCount: 2, mergeLinks: 2 });
        expect(await onHand(a.outputLotId)).toBe(100);
        // CONTROL: without the key the sources are gone and the blend is refused.
        await expect(blendLots(ctx(), input)).rejects.toMatchObject({ status: 400 });
    });
});
