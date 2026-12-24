/**
 * `receiveDelivery` — a product arrived, in one step.
 *
 * Executed against a real database: the product, the lot, the ledger movement
 * and the purchase are ONE transaction behind one key, and what makes that true
 * is the locks, the unique indexes and the hash chain together. A mocked `db`
 * would pass with any of them missing.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import { verifyLotBalances, verifyStockChain } from '@/lib/inventory/stock-ledger';
import { createLot, getLot, listLots, updateLot } from '@/app-layer/usecases/inventory';
import { receiveDelivery } from '@/app-layer/usecases/stock-receipt';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `rcv-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;
const newKey = () => `k-${randomUUID()}`;
let userId = '';
const units: Record<string, string> = {};

const ctx = (role: Role = Role.OWNER) =>
    makeRequestContext(role, { userId, tenantId: TENANT_ID, tenantSlug: TAG });

let seq = 0;
const newItem = async (
    unit: string,
    category: 'SEED' | 'FERTILIZER' | 'AMENDMENT' | 'FUEL' | 'HARVESTED_PRODUCE' | 'OTHER' = 'FERTILIZER',
) =>
    (await prisma.item.create({
        data: {
            tenantId: TENANT_ID,
            name: `Синтетичен продукт ${TAG} ${++seq}`,
            category,
            defaultUnitId: units[unit],
        },
    })).id;

const lotRow = (id: string) => prisma.inventoryLot.findUniqueOrThrow({ where: { id } });
const movements = (lotId: string) => prisma.stockTransaction.findMany({ where: { lotId } });
const counts = async () => ({
    items: await prisma.item.count({ where: { tenantId: TENANT_ID } }),
    lots: await prisma.inventoryLot.count({ where: { tenantId: TENANT_ID } }),
    movements: await prisma.stockTransaction.count({ where: { tenantId: TENANT_ID } }),
    costs: await prisma.costEntry.count({ where: { tenantId: TENANT_ID } }),
    audits: await prisma.auditLog.count({ where: { tenantId: TENANT_ID } }),
});

describeFn('receiving a delivery', () => {
    beforeAll(async () => {
        await prisma.$connect();
        await prisma.tenant.create({ data: { id: TENANT_ID, name: TENANT_ID, slug: TAG } });
        const email = `${TAG}@example.test`;
        userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
        await prisma.tenantMembership.create({
            data: { tenantId: TENANT_ID, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
        });
        for (const [key, name, measure] of [
            ['kg', 'Kilogram', 'WEIGHT'], ['t', 'Tonne', 'WEIGHT'], ['g', 'Gram', 'WEIGHT'], ['l', 'Litre', 'VOLUME'],
        ] as const) {
            units[key] = (await prisma.unit.upsert({
                where: { key }, update: {}, create: { key, symbol: key, name, measure },
            })).id;
        }
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    it('converts the quantity and the price into the unit the product is kept in', async () => {
        const itemId = await newItem('t');
        const res = await receiveDelivery(ctx(), {
            itemId, quantity: 100, unitId: units.kg, unitCostAmount: 0.8, receivedAt: '2026-05-04',
        }, newKey());

        expect(res).toMatchObject({
            item: { id: itemId, category: 'FERTILIZER', unit: { id: units.t, key: 't', symbol: 't' }, created: false },
            lot: { quantity: 0.1, unitCostAmount: 800 },
            onHandBefore: 0,
            onHandAfter: 0.1,
            costEntryId: null,
        });
        const [receipt] = await movements(res.lot.id);
        expect(receipt).toMatchObject({ type: 'RECEIPT', unitId: units.t, costCurrency: 'EUR' });
        expect(Number(receipt.quantityDelta)).toBe(0.1);
        expect(Number(receipt.costAmount)).toBe(80);
        expect(receipt.occurredAt.toISOString()).toBe('2026-05-04T00:00:00.000Z');
        expect(await lotRow(res.lot.id)).toMatchObject({ unitId: units.t, unitCostCurrency: 'EUR' });
    });

    it('keeps a typed total exact and rounds only the price per unit', async () => {
        const itemId = await newItem('kg');
        const res = await receiveDelivery(ctx(), { itemId, quantity: 3, totalCostAmount: 100 });
        expect(res.lot.unitCostAmount).toBe(33.3333);
        expect(Number((await movements(res.lot.id))[0].costAmount)).toBe(100);
    });

    it('leaves a delivery without a price unpriced, and one that was free at zero', async () => {
        const itemId = await newItem('kg');
        const bare = await receiveDelivery(ctx(), { itemId, quantity: 5 });
        expect(bare.lot.unitCostAmount).toBeNull();
        expect((await movements(bare.lot.id))[0]).toMatchObject({ costAmount: null, costCurrency: null });
        expect((await lotRow(bare.lot.id)).unitCostCurrency).toBeNull();

        const free = await receiveDelivery(ctx(), { itemId, quantity: 5, unitCostAmount: 0 });
        expect(free.lot.unitCostAmount).toBe(0);
        expect(Number((await movements(free.lot.id))[0].costAmount)).toBe(0);
    });

    it('numbers the lots of one product and day, and follows the farm\'s own clock', async () => {
        const itemId = await newItem('kg');
        const at = async (receivedAt: string) =>
            (await receiveDelivery(ctx(), { itemId, quantity: 1, receivedAt })).lot.lotCode;
        expect(await at('2026-05-04')).toBe('2026-05-04 · 1');
        // 21:30Z on the 3rd is 00:30 on the 4th in Sofia.
        expect(await at('2026-05-03T21:30:00.000Z')).toBe('2026-05-04 · 2');
        expect(await at('2026-05-05')).toBe('2026-05-05 · 1');
        // A removed lot keeps its code: the unique index still counts it.
        await prisma.inventoryLot.updateMany({
            where: { itemId, lotCode: '2026-05-04 · 2' }, data: { deletedAt: new Date() },
        });
        expect(await at('2026-05-04')).toBe('2026-05-04 · 3');
        // Another product starts from one.
        const other = await newItem('kg');
        expect((await receiveDelivery(ctx(), { itemId: other, quantity: 1, receivedAt: '2026-05-04' })).lot.lotCode)
            .toBe('2026-05-04 · 1');
    });

    it('two deliveries saved together get two codes and one unbroken chain', async () => {
        const itemId = await newItem('kg');
        const all = await Promise.all([1, 2, 3, 4].map((quantity) =>
            receiveDelivery(ctx(), { itemId, quantity, receivedAt: '2026-06-01' }, newKey())));
        expect(all.map((r) => r.lot.lotCode).sort()).toEqual([1, 2, 3, 4].map((n) => `2026-06-01 · ${n}`));
        expect(Math.max(...all.map((r) => r.onHandAfter))).toBe(10);
        await runInTenantContext(ctx(), async (db) => {
            expect(await verifyStockChain(db, TENANT_ID)).toMatchObject({ valid: true });
            expect(await verifyLotBalances(db, TENANT_ID)).toMatchObject({ healthy: true });
        });
    });

    it('creates the product in the same transaction, and none of it when a later step refuses', async () => {
        const name = `Синтетична семена ${TAG}`;
        const res = await receiveDelivery(ctx(), {
            newItem: { name, category: 'SEED', defaultUnitId: units.kg },
            quantity: 2, unitId: units.t, lotCode: 'ПАРТИДА-7',
        });
        expect(res).toMatchObject({
            item: { name, created: true }, lot: { lotCode: 'ПАРТИДА-7', quantity: 2000 }, onHandAfter: 2000,
        });

        const before = await counts();
        await expect(receiveDelivery(ctx(), {
            newItem: { name: `${name} друга`, category: 'SEED', defaultUnitId: units.kg },
            quantity: 2, unitId: units.l,
        })).rejects.toMatchObject({ status: 400, code: 'DELIVERY_UNIT_NOT_CONVERTIBLE' });
        await expect(receiveDelivery(ctx(), {
            newItem: { name: `${name} трета`, category: 'SEED', defaultUnitId: units.kg },
            quantity: 2, locationId: 'no-such-place',
        })).rejects.toMatchObject({ status: 400 });
        await expect(receiveDelivery(ctx(), {
            newItem: { name: name.toUpperCase(), category: 'SEED', defaultUnitId: units.kg }, quantity: 2,
        })).rejects.toMatchObject({ status: 409, code: 'ITEM_NAME_ALREADY_EXISTS' });
        await expect(receiveDelivery(ctx(), {
            newItem: { name: `${name} препарат`, category: 'PESTICIDE', defaultUnitId: units.l }, quantity: 2,
        })).rejects.toMatchObject({ status: 400, code: 'PESTICIDE_REGULATORY_FIELDS_REQUIRED' });
        expect(await counts()).toEqual(before);
    });

    it('writes the purchase to the costs, once, on the day of the delivery', async () => {
        const itemId = await newItem('kg', 'AMENDMENT');
        const key = newKey();
        const input = {
            itemId, quantity: 50, totalCostAmount: 40.5, receivedAt: '2026-05-03T21:30:00.000Z',
            supplier: 'Синт Агро ЕООД', recordPurchase: true,
        };
        const res = await receiveDelivery(ctx(), input, key);
        const cost = await prisma.costEntry.findUniqueOrThrow({ where: { id: res.costEntryId! } });
        expect(cost).toMatchObject({
            category: 'FERTILIZER', currency: 'EUR', itemId, supplier: 'Синт Агро ЕООД',
            allocationBasis: 'TARGET', plantingId: null, commodityCanonical: null, parcelId: null, locationId: null,
        });
        expect(Number(cost.amount)).toBe(40.5);
        expect(cost.incurredOn.toISOString()).toBe('2026-05-04T00:00:00.000Z');

        const before = await counts();
        expect(await receiveDelivery(ctx(), input, key)).toEqual(res);
        expect(await counts()).toEqual(before);
    });

    it('takes bought grain, and files its purchase under other costs', async () => {
        const itemId = await newItem('t', 'HARVESTED_PRODUCE');
        const res = await receiveDelivery(ctx(), {
            itemId, quantity: 10, unitCostAmount: 200, recordPurchase: true,
        });
        expect(await prisma.costEntry.findUniqueOrThrow({ where: { id: res.costEntryId! } }))
            .toMatchObject({ category: 'OTHER' });
    });

    it('answers a re-send with the first result, whatever has happened since', async () => {
        const itemId = await newItem('kg');
        await receiveDelivery(ctx(), { itemId, quantity: 120 });
        const key = newKey();
        const input = { itemId, quantity: 100, unitCostAmount: 1.5, receivedAt: '2026-05-04' };
        const [a, b] = await Promise.all([
            receiveDelivery(ctx(), input, key), receiveDelivery(ctx(), input, key),
        ]);
        expect(b).toEqual(a);
        expect(a).toMatchObject({ onHandBefore: 120, onHandAfter: 220 });

        // More stock, and a corrected price, do not rewrite what was answered.
        await receiveDelivery(ctx(), { itemId, quantity: 7 });
        await updateLot(ctx(), a.lot.id, { unitCostAmount: 9 });
        const before = await counts();
        expect(await receiveDelivery(ctx(), input, key)).toEqual(a);
        // The same body spelled with its defaults written out.
        expect(await receiveDelivery(ctx(), { ...input, supplier: null, recordPurchase: false }, key)).toEqual(a);
        expect(await counts()).toEqual(before);
    });

    it('refuses the same key with another body', async () => {
        const itemId = await newItem('kg');
        const key = newKey();
        await receiveDelivery(ctx(), { itemId, quantity: 100 }, key);
        const before = await counts();
        await expect(receiveDelivery(ctx(), { itemId, quantity: 1000 }, key))
            .rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
        expect(await counts()).toEqual(before);
    });

    it('leaves the key free when it refused, so the corrected form can send it again', async () => {
        // The form keeps one key per delivery and relies on both halves: a
        // refused body does not use the key up, a recorded one binds it.
        const itemId = await newItem('kg');
        const key = newKey();
        await expect(receiveDelivery(ctx(), { itemId, quantity: 1, unitId: units.l }, key))
            .rejects.toMatchObject({ code: 'DELIVERY_UNIT_NOT_CONVERTIBLE' });
        const saved = await receiveDelivery(ctx(), { itemId, quantity: 1 }, key);
        await expect(receiveDelivery(ctx(), { itemId, quantity: 2 }, key))
            .rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
        expect(await prisma.inventoryLot.findMany({ where: { itemId }, select: { id: true } }))
            .toEqual([{ id: saved.lot.id }]);
    });

    it('binds the body on the plain lot route too, and never answers one with the other', async () => {
        const itemId = await newItem('kg');
        const key = newKey();
        const input = { itemId, lotCode: `L-${TAG}`, initialQuantity: 10 };
        const lot = await createLot(ctx(), input, key);
        expect(await createLot(ctx(), input, key)).toEqual(lot);
        await expect(createLot(ctx(), { ...input, initialQuantity: 11 }, key))
            .rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
        await expect(receiveDelivery(ctx(), { itemId, quantity: 10 }, key))
            .rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
        // A lot recorded before the digest was kept is still answered.
        await prisma.inventoryLot.update({ where: { id: lot.id }, data: { requestDigest: null } });
        expect(await createLot(ctx(), input, key)).toEqual(lot);
    });

    it('says so when that batch number is already recorded for the product', async () => {
        const itemId = await newItem('kg');
        await receiveDelivery(ctx(), { itemId, quantity: 1, lotCode: 'A-1' });
        await expect(receiveDelivery(ctx(), { itemId, quantity: 1, lotCode: 'A-1' }))
            .rejects.toMatchObject({ status: 409, code: 'LOT_CODE_ALREADY_EXISTS' });
    });

    it('refuses a missing product, a price with nothing to record, and a quantity the column would lose', async () => {
        await expect(receiveDelivery(ctx(), { itemId: 'nope', quantity: 1 }))
            .rejects.toMatchObject({ status: 404, code: 'PRODUCT_NOT_FOUND' });
        const itemId = await newItem('t');
        await expect(receiveDelivery(ctx(), { itemId, quantity: 1, recordPurchase: true }))
            .rejects.toMatchObject({ status: 400, code: 'PURCHASE_NEEDS_PRICE' });
        await expect(receiveDelivery(ctx(), { itemId, quantity: 1, unitCostAmount: 0, recordPurchase: true }))
            .rejects.toMatchObject({ status: 400, code: 'PURCHASE_NEEDS_PRICE' });
        // 10 g of a product kept in tonnes is 0.00001 t — four decimals hold none of it.
        await expect(receiveDelivery(ctx(), { itemId, quantity: 10, unitId: units.g }))
            .rejects.toMatchObject({ status: 400, code: 'DELIVERY_QUANTITY_OUT_OF_RANGE' });
        await expect(receiveDelivery(ctx(), { itemId, quantity: 999_999_999, unitCostAmount: 9_999_999_999 }))
            .rejects.toMatchObject({ status: 400, code: 'DELIVERY_COST_OUT_OF_RANGE' });
    });

    it('refuses a price that four decimals would change, not only one they would erase', async () => {
        const itemId = await newItem('g');
        const before = await counts();
        // Euro per gram: 0.00005 would be stored as 0.0001 (twice the price) and
        // 0.00035 as 0.0004, and everything drawn from the lot is valued by it.
        for (const unitCostAmount of [0.05, 0.35]) {
            await expect(receiveDelivery(ctx(), { itemId, quantity: 1000, unitId: units.kg, unitCostAmount }))
                .rejects.toMatchObject({ status: 400, code: 'DELIVERY_COST_OUT_OF_RANGE' });
        }
        expect(await counts()).toEqual(before);
        // Within one part in a hundred the lot keeps a usable price.
        expect((await receiveDelivery(ctx(), { itemId, quantity: 1000, unitId: units.kg, unitCostAmount: 35 })).lot)
            .toMatchObject({ unitCostAmount: 0.035 });
    });

    it('gives a lot code when nothing is left of the typed one', async () => {
        const itemId = await newItem('kg');
        const key = newKey();
        const input = { itemId, quantity: 1, receivedAt: '2026-05-04', lotCode: '<b></b>' };
        const first = await receiveDelivery(ctx(), input, key);
        expect(first.lot.lotCode).toBe('2026-05-04 · 1');
        expect(await receiveDelivery(ctx(), input, key)).toEqual(first);
    });

    it('answers a new product it cannot take with a code, not an English sentence', async () => {
        const before = await counts();
        await expect(receiveDelivery(ctx(), {
            newItem: { name: `Без мярка ${TAG}`, category: 'SEED', defaultUnitId: 'no-such-unit' }, quantity: 1,
        })).rejects.toMatchObject({ status: 400, code: 'PRODUCT_UNIT_NOT_FOUND' });
        await expect(receiveDelivery(ctx(), {
            newItem: { name: '<b></b>', category: 'SEED', defaultUnitId: units.kg }, quantity: 1,
        })).rejects.toMatchObject({ status: 400, code: 'PRODUCT_NAME_REQUIRED' });
        expect(await counts()).toEqual(before);
    });

    it('sums the product over its lots in the product\'s unit, leaving sample stock out', async () => {
        const itemId = await newItem('kg');
        await receiveDelivery(ctx(), { itemId, quantity: 500 });
        const sample = await receiveDelivery(ctx(), { itemId, quantity: 40 });
        await prisma.inventoryLot.update({ where: { id: sample.lot.id }, data: { isSampleData: true } });
        // The product is moved to tonnes; its old lots keep their kilograms.
        await prisma.item.update({ where: { id: itemId }, data: { defaultUnitId: units.t } });
        expect(await receiveDelivery(ctx(), { itemId, quantity: 1 }))
            .toMatchObject({ onHandBefore: 0.5, onHandAfter: 1.5 });
    });

    it.each([Role.READER, Role.MECHANISATOR, Role.AUDITOR])('refuses a %s', async (role) => {
        const itemId = await newItem('kg');
        await expect(receiveDelivery(ctx(role), { itemId, quantity: 1 })).rejects.toMatchObject({ status: 403 });
        await expect(updateLot(ctx(role), 'any', { unitCostAmount: 1 })).rejects.toMatchObject({ status: 403 });
    });

    it('asks for the costs module only when the purchase is recorded', async () => {
        const itemId = await newItem('kg');
        await prisma.tenantModuleSettings.create({
            data: { tenantId: TENANT_ID, enabledModules: ['INVENTORY'] },
        });
        try {
            const before = await counts();
            await expect(receiveDelivery(ctx(), {
                itemId, quantity: 1, unitCostAmount: 1, recordPurchase: true,
            })).rejects.toMatchObject({ status: 403, code: 'MODULE_DISABLED' });
            expect(await counts()).toEqual(before);
            await expect(receiveDelivery(ctx(), { itemId, quantity: 1, unitCostAmount: 1 })).resolves
                .toMatchObject({ costEntryId: null });
        } finally {
            await prisma.tenantModuleSettings.deleteMany({ where: { tenantId: TENANT_ID } });
        }
    });
});

describeFn('correcting the price of a lot', () => {
    it('changes the lot, audits what it was, and leaves the posted movement alone', async () => {
        const itemId = await newItem('kg');
        const { lot } = await receiveDelivery(ctx(), { itemId, quantity: 10, unitCostAmount: 2 });
        const posted = await movements(lot.id);

        expect(await updateLot(ctx(), lot.id, { unitCostAmount: 3.5 }))
            .toEqual({ id: lot.id, locationId: null, unitCostAmount: 3.5, moved: false });
        expect((await getLot(ctx(), lot.id)).unitCostAmount).toBe(3.5);
        expect((await listLots(ctx(), { itemId }))[0].unitCostAmount).toBe(3.5);
        expect(await movements(lot.id)).toEqual(posted);

        // The same price again is not a change, so it is not audited as one.
        await updateLot(ctx(), lot.id, { unitCostAmount: 3.5 });
        await updateLot(ctx(), lot.id, { unitCostAmount: null });
        expect(await lotRow(lot.id)).toMatchObject({ unitCostAmount: null, unitCostCurrency: null });
        const audits = await prisma.auditLog.findMany({
            where: { tenantId: TENANT_ID, entityId: lot.id, action: 'UPDATE' }, orderBy: { createdAt: 'asc' },
        });
        // The receipt's own refresh of the on-hand is audited by the client extension.
        const corrections = audits.map((a) => a.detailsJson).filter((d) => 'before' in (d as object));
        expect(corrections).toEqual([
            expect.objectContaining({
                changedFields: ['unitCostAmount'], before: { unitCostAmount: 2 }, after: { unitCostAmount: 3.5 },
            }),
            expect.objectContaining({ before: { unitCostAmount: 3.5 }, after: { unitCostAmount: null } }),
        ]);
    });

    it('answers and audits the price the column keeps, and refuses one it would erase', async () => {
        const itemId = await newItem('g');
        const { lot } = await receiveDelivery(ctx(), { itemId, quantity: 10, unitCostAmount: 2 });
        for (const unitCostAmount of [0.00004, 0.00006]) {
            await expect(updateLot(ctx(), lot.id, { unitCostAmount }))
                .rejects.toMatchObject({ status: 400, code: 'DELIVERY_COST_OUT_OF_RANGE' });
        }
        expect(Number((await lotRow(lot.id)).unitCostAmount)).toBe(2);

        expect(await updateLot(ctx(), lot.id, { unitCostAmount: 3.123456 })).toMatchObject({ unitCostAmount: 3.1235 });
        expect(Number((await lotRow(lot.id)).unitCostAmount)).toBe(3.1235);
        // The same typed price again: nothing in the row would change.
        await updateLot(ctx(), lot.id, { unitCostAmount: 3.123456 });
        expect(await updateLot(ctx(), lot.id, { unitCostAmount: 0 })).toMatchObject({ unitCostAmount: 0 });
        const audits = await prisma.auditLog.findMany({
            where: { tenantId: TENANT_ID, entityId: lot.id, action: 'UPDATE' }, orderBy: { createdAt: 'asc' },
        });
        expect(audits.map((a) => a.detailsJson).filter((d) => 'before' in (d as object))).toEqual([
            expect.objectContaining({ before: { unitCostAmount: 2 }, after: { unitCostAmount: 3.1235 } }),
            expect.objectContaining({ before: { unitCostAmount: 3.1235 }, after: { unitCostAmount: 0 } }),
        ]);
    });

    it('moves and prices in one call, and refuses the whole of it when the place is wrong', async () => {
        const itemId = await newItem('kg');
        const { lot } = await receiveDelivery(ctx(), { itemId, quantity: 10 });
        const bin = await prisma.location.create({
            data: { tenantId: TENANT_ID, name: `Бункер ${TAG}`, kind: 'BIN' },
        });
        await expect(updateLot(ctx(), lot.id, { locationId: 'nope', unitCostAmount: 4 }))
            .rejects.toMatchObject({ status: 400 });
        expect((await lotRow(lot.id)).unitCostAmount).toBeNull();
        expect(await updateLot(ctx(), lot.id, { locationId: bin.id, unitCostAmount: 4 }))
            .toEqual({ id: lot.id, locationId: bin.id, unitCostAmount: 4, moved: true });
    });

    it('shows no price for a lot priced in another currency, rather than calling it euro', async () => {
        const itemId = await newItem('kg');
        const old = await createLot(ctx(), {
            itemId, lotCode: `BGN-${TAG}`, initialQuantity: 1, unitCostAmount: 10, unitCostCurrency: 'BGN',
        });
        expect((await getLot(ctx(), old.id)).unitCostAmount).toBeNull();
        await updateLot(ctx(), old.id, { unitCostAmount: 5 });
        expect(await lotRow(old.id)).toMatchObject({ unitCostCurrency: 'EUR' });
        expect((await getLot(ctx(), old.id)).unitCostAmount).toBe(5);
    });
});
