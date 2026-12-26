/**
 * «Преброй какво имаш» (DB-backed): the shelf becomes the books, and from the
 * first day on the diary deducts.
 *
 * `now` is passed in, so «today» is a fixed day in the past and the treatments
 * around it are real past work.
 */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { catalogUnitId } from '../helpers/catalog-units';
import { runInTenantContext } from '@/lib/db-context';
import { verifyLotBalances, verifyStockChain } from '@/lib/inventory/stock-ledger';
import { recordDiaryTreatment } from '@/app-layer/usecases/diary-treatment';
import { createLot } from '@/app-layer/usecases/inventory';
import { getStockCount, recordStockCount, type StockCountInput } from '@/app-layer/usecases/stock-count';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `stkcnt-${randomUUID().slice(0, 8)}`;
const YESTERDAY = '2026-05-09';
const TODAY = '2026-05-10';
const TOMORROW = '2026-05-11';
const NOW = new Date(`${TODAY}T15:00:00Z`);

let userId = '';
let tenantId = '';
let parcelId = '';
const units: Record<string, string> = {};
const tenants: string[] = [];

const ctx = (role: 'OWNER' | 'READER' = 'OWNER') => makeRequestContext(role, { userId, tenantId, tenantSlug: TAG });

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    const email = `${TAG}@example.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    for (const key of ['l', 'ml', 'kg', 'l-per-ha']) units[key] = await catalogUnitId(prisma, key);
});

/** A farm of its own per test: a count is about the whole farm. */
beforeEach(async () => {
    if (!DB_AVAILABLE) return;
    const slug = `${TAG}-${tenants.length}`;
    tenantId = (await prisma.tenant.create({ data: { name: slug, slug } })).id;
    tenants.push(tenantId);
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    const locationId = (await prisma.location.create({ data: { tenantId, name: 'Block' } })).id;
    parcelId = (await prisma.parcel.create({ data: { tenantId, locationId, name: 'A', areaHa: 4 } })).id;
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$disconnect();
});

const newProduct = async (unitKey = 'l', category: 'FERTILIZER' | 'HARVESTED_PRODUCE' = 'FERTILIZER') =>
    (
        await prisma.item.create({
            data: { tenantId, name: `Product ${randomUUID().slice(0, 8)}`, category, defaultUnitId: units[unitKey] },
        })
    ).id;

const lotOf = async (itemId: string, quantity: number, over: { unitKey?: string } = {}) =>
    (
        await createLot(ctx(), {
            itemId,
            lotCode: `L-${randomUUID().slice(0, 8)}`,
            ...(over.unitKey ? { unitId: units[over.unitKey] } : {}),
            initialQuantity: quantity,
            unitCostAmount: 2,
            unitCostCurrency: 'EUR',
            receivedAt: '2026-01-05T08:00:00.000Z',
        })
    ).id;

/** 5 L/ha on 4 ha: 20 litres. */
const treat = (itemId: string, day: string) =>
    recordDiaryTreatment(
        ctx(),
        {
            kind: 'SPRAY',
            occurredOn: day,
            parcelIds: [parcelId],
            productItemId: itemId,
            doseValue: 5,
            doseUnitId: units['l-per-ha'],
            title: 'Spray',
        },
        randomUUID(),
    );

const count = (from: string, lines: StockCountInput['lines'], now = NOW) =>
    recordStockCount(ctx(), { from, lines }, now);

const lotsOf = (itemId: string) =>
    prisma.inventoryLot.findMany({ where: { tenantId, itemId, deletedAt: null }, orderBy: { createdAt: 'asc' } });
const balance = async (itemId: string) =>
    (await lotsOf(itemId)).reduce((sum, l) => sum + Number(l.quantityOnHand), 0);
const movements = (itemId: string) =>
    prisma.stockTransaction.findMany({ where: { tenantId, lot: { itemId } }, orderBy: { createdAt: 'asc' } });
const notes = async () =>
    (await prisma.operationParcel.findMany({ where: { tenantId }, orderBy: { completedAt: 'asc' } })).map((l) => l.stockNote);
const firstDay = async () =>
    (await prisma.tenant.findUniqueOrThrow({ where: { id: tenantId } })).stockUseFrom?.toISOString().slice(0, 10) ?? null;

afterEach(async () => {
    if (!DB_AVAILABLE) return;
    const [chain, balances] = await runInTenantContext(ctx(), async (db) => [
        await verifyStockChain(db, tenantId),
        await verifyLotBalances(db, tenantId),
    ]);
    expect(chain).toMatchObject({ valid: true });
    expect(balances).toMatchObject({ healthy: true });
});

describeFn('counting the store (DB-backed)', () => {
    it('sets the balance both ways, with a reason and without a cost', async () => {
        const [less, more] = [await newProduct(), await newProduct()];
        await lotOf(less, 100);
        await lotOf(more, 100);

        const result = await count(TODAY, [{ itemId: less, quantity: 60 }, { itemId: more, quantity: 130 }]);

        expect(await balance(less)).toBe(60);
        expect(await balance(more)).toBe(130);
        expect(result.products).toEqual([
            expect.objectContaining({ itemId: less, onHandBefore: 100, onHandAfter: 60 }),
            expect.objectContaining({ itemId: more, onHandBefore: 100, onHandAfter: 130 }),
        ]);
        expect((await movements(less)).at(-1)).toMatchObject({ type: 'ADJUSTMENT', reason: 'STOCK_COUNT', costAmount: null });
        expect(await prisma.costEntry.count({ where: { tenantId } })).toBe(0);
        expect(await firstDay()).toBe(TODAY);
    });

    it('sent twice, changes nothing the second time', async () => {
        const [inBooks, first] = [await newProduct(), await newProduct()];
        await lotOf(inBooks, 100);
        const lines = [{ itemId: inBooks, quantity: 60 }, { itemId: first, quantity: 5, unitCostAmount: 3 }];
        await count(TODAY, lines);
        const before = [...(await movements(inBooks)), ...(await movements(first))].length;

        await count(TODAY, lines);

        expect([...(await movements(inBooks)), ...(await movements(first))]).toHaveLength(before);
        expect(await lotsOf(first)).toHaveLength(1);
    });

    it('something the books never had becomes a lot, with its price', async () => {
        const item = await newProduct();
        await count(TODAY, [{ itemId: item, quantity: 25, unitCostAmount: 3 }]);

        const [lot, ...rest] = await lotsOf(item);
        expect(rest).toEqual([]);
        expect(lot).toMatchObject({ lotCode: `${TODAY} · 1`, unitCostCurrency: 'EUR' });
        expect([Number(lot.quantityOnHand), Number(lot.unitCostAmount)]).toEqual([25, 3]);
        // It did not arrive today, and it is not a purchase.
        expect(await movements(item)).toEqual([expect.objectContaining({ type: 'ADJUSTMENT', reason: 'STOCK_COUNT' })]);
    });

    it('a product with nothing in it makes no lot', async () => {
        const item = await newProduct();
        await count(TODAY, [{ itemId: item, quantity: 0 }]);
        expect(await lotsOf(item)).toEqual([]);
    });

    it('a quantity and its price in another unit', async () => {
        const item = await newProduct('l');
        await count(TODAY, [{ itemId: item, quantity: 1500, unitId: units.ml, unitCostAmount: 0.002 }]);
        const [lot] = await lotsOf(item);
        expect([Number(lot.quantityOnHand), Number(lot.unitCostAmount)]).toEqual([1.5, 2]);
    });

    it('a product left out keeps its balance', async () => {
        const [counted, left] = [await newProduct(), await newProduct()];
        await lotOf(left, 40);
        await count(TODAY, [{ itemId: counted, quantity: 1 }]);
        expect(await balance(left)).toBe(40);
    });

    it('refuses produce, an unknown product, another measure and another day', async () => {
        const item = await newProduct();
        const produce = await newProduct('kg', 'HARVESTED_PRODUCE');
        await expect(count(TODAY, [{ itemId: produce, quantity: 1 }])).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
        await expect(count(TODAY, [{ itemId: 'nope', quantity: 1 }])).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
        await expect(count(TODAY, [{ itemId: item, quantity: 1, unitId: units.kg }])).rejects.toMatchObject({
            code: 'DELIVERY_UNIT_NOT_CONVERTIBLE',
        });
        for (const day of [YESTERDAY, '2026-05-12']) {
            await expect(count(day, [{ itemId: item, quantity: 1 }])).rejects.toMatchObject({ code: 'STOCK_COUNT_DAY_NOT_ALLOWED' });
        }
        expect(await firstDay()).toBeNull();
    });

    it('a later count does not start before the last one', async () => {
        const item = await newProduct();
        await count(TOMORROW, [{ itemId: item, quantity: 5 }]);
        await expect(count(TODAY, [{ itemId: item, quantity: 5 }])).rejects.toMatchObject({ code: 'STOCK_COUNT_DAY_NOT_ALLOWED' });
        expect((await getStockCount(ctx(), NOW)).days).toEqual([TOMORROW]);
    });

    it('a reader cannot count', async () => {
        await expect(recordStockCount(ctx('READER'), { from: TODAY, lines: [] }, NOW)).rejects.toMatchObject({ status: 403 });
    });

    it('two people counting at once: the last count stands, the ledger holds', async () => {
        const item = await newProduct();
        await Promise.all([
            count(TODAY, [{ itemId: item, quantity: 30 }]),
            count(TODAY, [{ itemId: item, quantity: 50 }]),
        ]);
        expect([30, 50]).toContain(await balance(item));
        expect(await lotsOf(item)).toHaveLength(1);
    });
});

describeFn('the count and the diary (DB-backed)', () => {
    it('before a count the diary does not deduct, after it it does', async () => {
        const item = await newProduct();
        await lotOf(item, 100);
        await treat(item, YESTERDAY);
        expect(await balance(item)).toBe(100);

        await count(TODAY, [{ itemId: item, quantity: 80 }]);
        // Yesterday's use is inside what was counted.
        expect(await balance(item)).toBe(80);
        expect(await notes()).toEqual(['BEFORE_START']);

        await treat(item, TODAY);
        expect(await balance(item)).toBe(60);
        expect(await notes()).toEqual(['BEFORE_START', null]);
    });

    it('from today: what is already recorded for today comes off the count', async () => {
        const item = await newProduct();
        await lotOf(item, 100);
        await treat(item, TODAY);

        const result = await count(TODAY, [{ itemId: item, quantity: 90 }]);

        expect(result).toMatchObject({ settledUses: 1 });
        expect(await balance(item)).toBe(70);
        // The same count again: 90 before today's work is still 70 after it.
        await count(TODAY, [{ itemId: item, quantity: 90 }]);
        expect(await balance(item)).toBe(70);
    });

    it('from tomorrow: what is left after today is what stays', async () => {
        const item = await newProduct();
        await treat(item, TODAY);

        const result = await count(TOMORROW, [{ itemId: item, quantity: 35 }]);

        expect(result).toMatchObject({ settledUses: 0 });
        expect(await balance(item)).toBe(35);
        expect(await notes()).toEqual(['BEFORE_START']);
    });

    it('a second count: uses since the first stay on the ledger and in the cost', async () => {
        const item = await newProduct();
        await lotOf(item, 100);
        await count(YESTERDAY, [{ itemId: item, quantity: 100 }], new Date(`${YESTERDAY}T06:00:00Z`));
        await treat(item, YESTERDAY);
        expect(await balance(item)).toBe(80);

        await count(TODAY, [{ itemId: item, quantity: 75 }]);

        expect(await balance(item)).toBe(75);
        const uses = (await movements(item)).filter((m) => m.type === 'CONSUMPTION');
        expect(uses.map((u) => Number(u.quantityDelta))).toEqual([-20]);
        expect(await firstDay()).toBe(TODAY);
    });

    it('lists what there is to count', async () => {
        const [inBooks, usedOnly, unused] = [await newProduct(), await newProduct(), await newProduct()];
        const produce = await newProduct('kg', 'HARVESTED_PRODUCE');
        await lotOf(inBooks, 100);
        await lotOf(produce, 100);
        await treat(usedOnly, TODAY);

        const view = await getStockCount(ctx(), NOW);

        expect(view).toMatchObject({ stockUseFrom: null, days: [TODAY, TOMORROW], usedToday: true });
        expect(new Map(view.products.map((p) => [p.itemId, [p.onHand, p.hasLots]]))).toEqual(
            new Map([[inBooks, [100, true]], [usedOnly, [0, false]]]),
        );
        expect(view.products.map((p) => p.itemId)).not.toContain(unused);
    });
});
