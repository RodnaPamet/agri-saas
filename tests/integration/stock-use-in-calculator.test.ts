/**
 * Stock used on a parcel is a cost of the crop that stood there (DB-backed).
 *
 * The calculator only ever read a use of stock through `LogPlanting`, and a
 * farm that keeps its crop on the parcel has no plantings at all, so everything
 * it spread, sowed or sprayed cost it nothing. These tests start from a
 * completed task or a movement in the ledger and read the answer back out of
 * `getGrainNetWorth`, because the chain between the two is the thing that broke.
 *
 * Every parcel has an area (without one a task deducts nothing) and the lots
 * are priced unless the test is about a missing price.
 */
import { PrismaClient, Role, MembershipStatus, type ItemCategory, type CostCategory } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import { appendStockTransaction } from '@/lib/inventory/stock-ledger';
import { createFieldOperation, markOperationParcel } from '@/app-layer/usecases/field-operation';
import { deleteLogEntry } from '@/app-layer/usecases/journal';
import { getGrainNetWorth } from '@/app-layer/usecases/grain-net-worth';
import { getStockUseCost } from '@/app-layer/usecases/stock-use-cost';
import { currentHarvestYear } from '@/lib/grain/harvest-year';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `stkuse-${randomUUID().slice(0, 8)}`;
/** The harvest year of today, and a day safely inside it. */
const YEAR = currentHarvestYear();
const day = (year: number, month: number, d = 15) => new Date(Date.UTC(year, month - 1, d, 9));

let userId = '';
const units: Record<string, string> = {};
const tenants: string[] = [];

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    const email = `${TAG}@example.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    // The real units: a dose only becomes a quantity when its key is known.
    const unit = async (key: string, measure: 'VOLUME' | 'WEIGHT' | 'RATE') => {
        units[key] = (
            await prisma.unit.upsert({ where: { key }, update: {}, create: { key, name: key, symbol: key, measure } })
        ).id;
    };
    await unit('kg', 'WEIGHT');
    await unit('g', 'WEIGHT');
    await unit('kg-per-ha', 'RATE');
    await unit('g-per-ha', 'RATE');
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    try {
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            for (const id of tenants) {
                await tx.$executeRawUnsafe('DELETE FROM "StockTransaction" WHERE "tenantId" = $1', id);
            }
        });
    } catch {
        /* globalSetup resets the database */
    }
    await prisma.$disconnect();
});

/** One farm per test, so no figure can come from another test's ledger. */
async function farm() {
    const slug = `${TAG}-${randomUUID().slice(0, 8)}`;
    const tenantId = (await prisma.tenant.create({ data: { name: `T ${slug}`, slug } })).id;
    tenants.push(tenantId);
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    const ctx = makeRequestContext('OWNER', { userId, tenantId, tenantSlug: slug });
    const locationId = (await prisma.location.create({ data: { tenantId, name: `Block ${slug}` } })).id;

    const parcel = async (cropType: string | null, areaHa = 4) =>
        (
            await prisma.parcel.create({
                data: { tenantId, locationId, name: `P ${randomUUID().slice(0, 6)}`, areaHa, cropType },
            })
        ).id;

    const cropYear = (parcelId: string, year: number, cropType: string, dates: { sownAt?: Date; harvestedAt?: Date } = {}) =>
        prisma.parcelCropSeason.create({ data: { tenantId, parcelId, year, cropType, ...dates } });

    /** A product with one lot of 1000 in it; `price` null is a lot nobody priced. */
    const product = async (
        price: number | null,
        opts: { category?: ItemCategory; unit?: string; currency?: string } = {},
    ) => {
        const unitId = units[opts.unit ?? 'kg'];
        const name = `Product ${randomUUID().slice(0, 6)}`;
        const itemId = (
            await prisma.item.create({
                data: { tenantId, name, category: opts.category ?? 'FERTILIZER', defaultUnitId: unitId },
            })
        ).id;
        const lotCode = `L-${randomUUID().slice(0, 8)}`;
        const lotId = (
            await prisma.inventoryLot.create({
                data: {
                    tenantId,
                    itemId,
                    lotCode,
                    unitId,
                    unitCostAmount: price,
                    unitCostCurrency: price == null ? null : (opts.currency ?? 'EUR'),
                },
            })
        ).id;
        await runInTenantContext(ctx, (db) =>
            appendStockTransaction(db, ctx, { lotId, type: 'RECEIPT', quantityDelta: 1000, unitId }),
        );
        return { itemId, lotId, lotCode, unitId, name, price, currency: opts.currency ?? 'EUR' };
    };

    /** The real path: a task on the parcels, every line completed. */
    const task = async (parcelIds: string[], itemId: string, dose: number, doseUnit = 'kg-per-ha', on?: Date) => {
        const job = await createFieldOperation(ctx, locationId, {
            assigneeUserId: userId,
            parcelIds,
            productItemId: itemId,
            doseValue: dose,
            doseUnitId: units[doseUnit],
        });
        const lines = await prisma.operationParcel.findMany({ where: { taskId: job.taskId }, select: { id: true } });
        const entryIds: string[] = [];
        for (const line of lines) {
            await markOperationParcel(ctx, job.taskId, line.id, 'DONE');
            const entry = await prisma.logEntry.findFirstOrThrow({
                where: { tenantId, operationParcelId: line.id },
                select: { id: true },
            });
            if (on) await prisma.logEntry.update({ where: { id: entry.id }, data: { occurredAt: on } });
            entryIds.push(entry.id);
        }
        return entryIds;
    };

    /** A cost typed for a crop, as the form writes one. */
    const typed = (category: CostCategory, commodity: string, amount: number, incurredOn = new Date()) =>
        prisma.costEntry.create({
            data: {
                tenantId,
                category,
                amount,
                currency: 'EUR',
                incurredOn,
                allocationBasis: 'CROP',
                commodityCanonical: commodity,
            },
        });

    /** A planting on the parcel in a season that covers the harvest year. */
    const planting = async (parcelId: string | null, commodity: string, areaHa: number, year = YEAR) => {
        const season =
            (await prisma.season.findFirst({ where: { tenantId, year } })) ??
            (await prisma.season.create({
                data: { tenantId, name: `S ${year}`, year, startDate: day(year - 1, 10, 1), endDate: day(year, 9, 30) },
            }));
        const cropType = await prisma.cropType.create({
            data: { tenantId, name: `${commodity} ${randomUUID().slice(0, 6)}`, commodityCanonical: commodity },
        });
        const plan = await prisma.cropPlan.create({
            data: { tenantId, seasonId: season.id, cropTypeId: cropType.id, name: `Plan ${commodity}`, firstSowDate: day(year, 1) },
        });
        return (
            await prisma.planting.create({
                data: { tenantId, cropPlanId: plan.id, parcelId, areaM2: areaHa * 10_000, method: 'DIRECT_SOW', successionNumber: 1 },
            })
        ).id;
    };

    /** A use nobody recorded a field for: the journal was switched off. */
    const looseUse = (p: { lotId: string; unitId: string }, quantity: number) =>
        runInTenantContext(ctx, (db) =>
            appendStockTransaction(db, ctx, {
                lotId: p.lotId,
                type: 'CONSUMPTION',
                quantityDelta: -quantity,
                unitId: p.unitId,
            }),
        );

    const calculator = () => getGrainNetWorth(ctx);
    return { typed, planting, looseUse, tenantId, ctx, locationId, parcel, cropYear, product, task, calculator };
}

const rowOf = (result: Awaited<ReturnType<typeof getGrainNetWorth>>, commodity: string) =>
    result.rows.find((r) => r.commodity === commodity);

describeFn('stock used on a parcel is a cost of its crop', () => {
    it('a farm with NO plantings: a completed task costs the crop on the parcel', async () => {
        const f = await farm();
        const wheat = await f.parcel('Пшеница');
        await f.parcel('Царевица');
        const p = await f.product(0.5);
        await f.task([wheat], p.itemId, 24); // 24 kg/ha over 4 ha = 96 kg at 0.50

        const result = await f.calculator();

        expect(rowOf(result, 'wheat')?.cashCostTotal).toBe(48);
        expect(rowOf(result, 'maize')?.cashCostTotal ?? 0).toBe(0);
    });

    it('two crops, a parcel without a crop and a crop we do not price add up to the farm total', async () => {
        const f = await farm();
        const parcels = [
            await f.parcel('Пшеница', 4),
            await f.parcel('Царевица', 2),
            await f.parcel(null, 1),
            await f.parcel('Лавандула', 3),
        ];
        const p = await f.product(0.5);
        await f.task(parcels, p.itemId, 24);
        await f.looseUse(p, 10);

        const { stockUse, rows } = await f.calculator();

        expect(stockUse.total).toBe(125);
        expect(stockUse.byCrop).toEqual([
            { commodity: null, amount: 48 },
            { commodity: 'wheat', amount: 48 },
            { commodity: 'maize', amount: 24 },
        ]);
        expect(stockUse.withoutParcel).toBe(5);
        expect(stockUse.byCategory).toEqual([{ category: 'FERTILIZER', amount: 125 }]);
        expect(rows.map((r) => [r.commodity, r.cashCostTotal])).toEqual([
            ['wheat', 48],
            ['maize', 24],
        ]);
        expect(rows[0].stockUseByCategory).toEqual([
            { category: 'FERTILIZER', amount: 48 },
        ]);
    });

    it('a parcel whose crop changes between years: each use costs the crop of its own year', async () => {
        const f = await farm();
        const parcel = await f.parcel('Пшеница');
        await f.cropYear(parcel, YEAR - 1, 'Царевица');
        const p = await f.product(0.5);
        await f.task([parcel], p.itemId, 24, 'kg-per-ha', day(YEAR - 1, 4));
        await f.task([parcel], p.itemId, 12, 'kg-per-ha', day(YEAR, 1));

        const result = await f.calculator();

        expect(rowOf(result, 'maize')?.cashCostTotal).toBe(48);
        expect(rowOf(result, 'wheat')?.cashCostTotal).toBe(24);
    });

    it('a past year nobody recorded a crop for is «без култура», never today\'s crop', async () => {
        const f = await farm();
        const parcel = await f.parcel('Пшеница');
        const p = await f.product(0.5);
        await f.task([parcel], p.itemId, 24, 'kg-per-ha', day(YEAR - 2, 4));

        const result = await f.calculator();

        expect(rowOf(result, 'wheat')?.cashCostTotal).toBe(0);
        expect(result.stockUse.byCrop).toEqual([{ commodity: null, amount: 48 }]);
    });

    it('an autumn use costs the harvest it feeds, not the crop that was just cut', async () => {
        const f = await farm();
        const parcel = await f.parcel(null);
        await f.cropYear(parcel, YEAR - 1, 'Слънчоглед');
        await f.cropYear(parcel, YEAR, 'Ечемик');
        const p = await f.product(0.5);
        await f.task([parcel], p.itemId, 24, 'kg-per-ha', day(YEAR - 1, 10, 20));

        const result = await f.calculator();

        expect(rowOf(result, 'barley')?.cashCostTotal).toBe(48);
        expect(rowOf(result, 'sunflower')).toBeUndefined();
    });

    it('a second crop in one year: the dates say which of the two the work was for', async () => {
        const f = await farm();
        const parcel = await f.parcel(null);
        await f.cropYear(parcel, YEAR - 1, 'Ечемик', { harvestedAt: day(YEAR - 1, 6, 20) });
        await f.cropYear(parcel, YEAR - 1, 'Царевица', { sownAt: day(YEAR - 1, 7, 1) });
        const p = await f.product(0.5);
        await f.task([parcel], p.itemId, 24, 'kg-per-ha', day(YEAR - 1, 4));
        await f.task([parcel], p.itemId, 12, 'kg-per-ha', day(YEAR - 1, 8));

        const result = await f.calculator();

        expect(rowOf(result, 'barley')?.cashCostTotal).toBe(48);
        expect(rowOf(result, 'maize')?.cashCostTotal).toBe(24);
    });

    it('a deleted record takes its cost back and is not counted as «без цена»', async () => {
        const f = await farm();
        const wheat = await f.parcel('Пшеница');
        const priced = await f.product(0.5);
        const unpriced = await f.product(null);
        const entries = [
            ...(await f.task([wheat], priced.itemId, 24)),
            ...(await f.task([wheat], unpriced.itemId, 24)),
        ];
        const before = await f.calculator();
        expect([before.stockUse.total, before.stockUse.unpriced.count]).toEqual([48, 1]);

        for (const id of entries) await deleteLogEntry(f.ctx, id);

        const { stockUse, rows, unvalued } = await f.calculator();
        expect(stockUse).toMatchObject({ total: 0, byCrop: [], unpriced: { count: 0, products: [] } });
        expect(unvalued).toEqual({ noUnitCost: 0, unitMismatch: 0 });
        expect(rows.map((r) => r.cashCostTotal)).toEqual([0]);
    });

    it('a part of a use taken back leaves the rest of its cost', async () => {
        const f = await farm();
        const wheat = await f.parcel('Пшеница');
        const p = await f.product(0.5);
        const [entryId] = await f.task([wheat], p.itemId, 24);
        await runInTenantContext(f.ctx, (db) =>
            appendStockTransaction(db, f.ctx, {
                lotId: p.lotId,
                type: 'CONSUMPTION',
                quantityDelta: 16,
                unitId: p.unitId,
                logEntryId: entryId,
            }),
        );

        expect(rowOf(await f.calculator(), 'wheat')?.cashCostTotal).toBe(40);
    });

    it('a lot without a price is named and counted, and a price typed later reaches the work', async () => {
        const f = await farm();
        const wheat = await f.parcel('Пшеница');
        const p = await f.product(null);
        await f.task([wheat], p.itemId, 24);

        const before = await f.calculator();
        expect(before.stockUse.unpriced).toEqual({
            count: 1,
            products: [p.name],
            lots: [{ lotId: p.lotId, lotCode: p.lotCode, productName: p.name }],
        });
        expect(before.stockUse.total).toBe(0);
        expect(before.stockUse.byCrop).toEqual([]);
        expect(rowOf(before, 'wheat')).toMatchObject({ unvaluedNoUnitCost: 1, cashCostTotal: 0 });

        await prisma.inventoryLot.update({
            where: { id: p.lotId },
            data: { unitCostAmount: 0.75, unitCostCurrency: 'EUR' },
        });

        const after = await f.calculator();
        expect(rowOf(after, 'wheat')).toMatchObject({ unvaluedNoUnitCost: 0, cashCostTotal: 72 });
        expect(after.stockUse.unpriced.count).toBe(0);
    });

    it('a dose in grams from a lot kept in kilograms is priced by the kilogram', async () => {
        const f = await farm();
        const wheat = await f.parcel('Пшеница');
        const p = await f.product(80, { category: 'PESTICIDE' });
        await f.task([wheat], p.itemId, 150, 'g-per-ha'); // 600 g = 0.6 kg

        const result = await f.calculator();

        expect(rowOf(result, 'wheat')?.stockUseByCategory).toEqual([{ category: 'PESTICIDE', amount: 48 }]);
    });

    it('a lot priced in another currency is named and never added in', async () => {
        const f = await farm();
        const wheat = await f.parcel('Пшеница');
        const p = await f.product(0.5, { currency: 'RON' });
        await f.task([wheat], p.itemId, 24);

        const result = await f.calculator();

        expect(result.stockUse).toMatchObject({ total: 0, otherCurrencies: ['RON'], unpriced: { count: 0 } });
        expect(rowOf(result, 'wheat')?.attributedCropCostCurrencies).toEqual(['RON']);
    });

    describe('a typed crop cost replaces the measured use of its own kind', () => {
        async function twoCrops() {
            const f = await farm();
            const parcels = [await f.parcel('Пшеница', 4), await f.parcel('Царевица', 2)];
            const p = await f.product(0.5);
            await f.task(parcels, p.itemId, 24);
            return f;
        }

        it('typed fertiliser on wheat replaces fertiliser on wheat only, and says how much', async () => {
            const f = await twoCrops();
            await f.typed('FERTILIZER', 'wheat', 60);

            const result = await f.calculator();

            expect(rowOf(result, 'wheat')).toMatchObject({ cashCostTotal: 60, attributedCropCost: 0, stockUseByCategory: [] });
            expect(rowOf(result, 'maize')?.cashCostTotal).toBe(24);
            expect(result.stockUse.replacedByTyped).toEqual([
                { commodity: 'wheat', category: 'FERTILIZER', amount: 48 },
            ]);
            // What left the store is a fact whatever was typed.
            expect(result.stockUse.total).toBe(72);
        });

        it('typed fuel replaces none of the fertiliser', async () => {
            const f = await twoCrops();
            await f.typed('FUEL', 'wheat', 60);

            const result = await f.calculator();

            expect(rowOf(result, 'wheat')?.cashCostTotal).toBe(108);
            expect(result.stockUse.replacedByTyped).toEqual([]);
        });

        it('a typed cost for another season replaces nothing', async () => {
            const f = await twoCrops();
            await f.typed('FERTILIZER', 'wheat', 60, day(YEAR - 1, 4));

            const result = await f.calculator();

            expect(rowOf(result, 'wheat')?.cashCostTotal).toBe(108);
            expect(result.stockUse.replacedByTyped).toEqual([]);
        });
    });

    it('a farm WITH plantings: a use is on the planting, once', async () => {
        const f = await farm();
        // The parcel says maize; the season's plan says otherwise and wins.
        const parcel = await f.parcel('Царевица');
        await f.planting(parcel, 'wheat', 3);
        await f.planting(parcel, 'barley', 1);
        const p = await f.product(0.5);
        await f.task([parcel], p.itemId, 24);

        const result = await f.calculator();

        expect(rowOf(result, 'wheat')?.cashCostTotal).toBe(36);
        expect(rowOf(result, 'barley')?.cashCostTotal).toBe(12);
        expect(rowOf(result, 'maize')?.cashCostTotal ?? 0).toBe(0);
        expect(result.stockUse.total).toBe(48);
    });

    it('plantings the record names share the use evenly, to the cent, whatever stands on the parcel', async () => {
        const f = await farm();
        const parcel = await f.parcel('Царевица');
        const named = [
            await f.planting(parcel, 'wheat', 3),
            await f.planting(parcel, 'barley', 1),
            await f.planting(parcel, 'oats', 7),
        ];
        await f.planting(parcel, 'maize', 5);
        const p = await f.product(0.5);
        const [logEntryId] = await f.task([parcel], p.itemId, 20); // 80 kg = 40.00, which three cannot share evenly
        for (const plantingId of named) {
            await prisma.logPlanting.create({ data: { tenantId: f.tenantId, logEntryId, plantingId, stage: 'SOW' } });
        }

        const { shares, capped } = await getStockUseCost(f.ctx);

        expect(capped).toBe(false);
        expect(shares.map((s) => s.plantingId).sort()).toEqual([...named].sort());
        expect(shares.map((s) => s.amount).sort()).toEqual([13.33, 13.33, 13.34]);
    });

    it('one season holds the uses its plantings carry and those of its harvest year that none carries', async () => {
        const f = await farm();
        const planted = await f.parcel(null);
        const bare = await f.parcel('Царевица');
        const plantingId = await f.planting(planted, 'wheat', 4);
        await f.planting(planted, 'barley', 4, YEAR - 1);
        const p = await f.product(0.5);
        await f.task([planted], p.itemId, 24, 'kg-per-ha', day(YEAR, 3));
        await f.task([bare], p.itemId, 10, 'kg-per-ha', day(YEAR, 3));
        await f.task([planted, bare], p.itemId, 50, 'kg-per-ha', day(YEAR - 1, 3));
        const season = await prisma.season.findFirstOrThrow({ where: { tenantId: f.tenantId, year: YEAR } });

        const { shares } = await getStockUseCost(f.ctx, { seasonId: season.id });

        expect(shares.map((s) => [s.harvestYear, s.plantingId, s.amount]).sort((a, b) => Number(b[2]) - Number(a[2]))).toEqual([
            [YEAR, plantingId, 48],
            [YEAR, null, 20],
        ]);
    });

    it('refuses somebody who may not read the farm', async () => {
        const f = await farm();
        const stranger = { ...f.ctx, permissions: { ...f.ctx.permissions, canRead: false } };
        await expect(getStockUseCost(stranger)).rejects.toThrow(/permission/i);
    });

    it('bought for 80 and used for 48: the purchase is 80, the crop cost 48, and nothing is 128', async () => {
        const f = await farm();
        const wheat = await f.parcel('Пшеница');
        const p = await f.product(0.5);
        await prisma.costEntry.create({
            data: { tenantId: f.tenantId, category: 'FERTILIZER', amount: 80, currency: 'EUR', incurredOn: new Date(), itemId: p.itemId },
        });
        await f.task([wheat], p.itemId, 24);

        const result = await f.calculator();

        expect(result.cashOut).toEqual([{ currency: 'EUR', amount: 80, categories: ['FERTILIZER'] }]);
        expect(rowOf(result, 'wheat')?.cashCostTotal).toBe(48);
        expect(JSON.stringify(result)).not.toMatch(/\b128\b/);
    });

    it('on a random farm the crops, «без култура» and «без парцел» add up to the cent', async () => {
        const f = await farm();
        // Seeded, so a failure is the same failure on the next run.
        let seed = 20261224;
        const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
        const crops = ['Пшеница', 'Царевица', 'Рапица', 'Лавандула', null];
        const parcels: string[] = [];
        for (let i = 0; i < 9; i++) parcels.push(await f.parcel(crops[i % 5], Math.round(rnd() * 900 + 13) / 100));
        for (const area of [1.11, 2.23, 0.77]) await f.planting(parcels[0], area > 1 ? 'wheat' : 'oats', area);
        const products = [
            await f.product(0.3333, { category: 'FERTILIZER' }),
            await f.product(1.0707, { category: 'SEED' }),
            await f.product(17.29, { category: 'PESTICIDE' }),
        ];
        for (const [i, p] of products.entries()) {
            await f.task(parcels.filter((_, n) => n % (i + 1) === 0), p.itemId, Math.round(rnd() * 90 + 7) / 100);
            await f.looseUse(p, Math.round(rnd() * 900) / 1000);
        }

        const { stockUse, rows } = await f.calculator();
        const c = (n: number) => Math.round(n * 100);
        const sum = (ns: number[]) => ns.reduce((s, n) => s + c(n), 0);

        expect(stockUse.total).toBeGreaterThan(0);
        expect(sum(stockUse.byCrop.map((x) => x.amount)) + c(stockUse.withoutParcel)).toBe(c(stockUse.total));
        expect(sum(stockUse.byCategory.map((x) => x.amount))).toBe(c(stockUse.total));
        // The rows carry exactly the crops' part: nothing typed, nothing replaced.
        for (const { commodity, amount } of stockUse.byCrop) {
            if (commodity) expect(rows.find((r) => r.commodity === commodity)?.attributedCropCost).toBe(amount);
        }
    });

    it('reads the same number of times for one parcel as for eight', async () => {
        const reads = async (parcelCount: number) => {
            const f = await farm();
            const parcels: string[] = [];
            for (let i = 0; i < parcelCount; i++) parcels.push(await f.parcel(i % 2 ? 'Пшеница' : 'Царевица'));
            const p = await f.product(0.5);
            await f.task(parcels, p.itemId, 2);
            await f.calculator(); // warm: keys and settings are cached per farm
            const spy = jest.spyOn(Client.prototype, 'query');
            try {
                await f.calculator();
                // The farm's own tables: prices and settings are cached on a
                // clock of their own and are read or not whatever the size.
                return spy.mock.calls.filter(([q]) =>
                    /FROM "public"\."(StockTransaction|InventoryLot|LogEntry|LogPlanting|Planting|Parcel|ParcelCropSeason|Item)"/.test(
                        typeof q === 'string' ? q : ((q as unknown as { text?: string })?.text ?? ''),
                    ),
                ).length;
            } finally {
                spy.mockRestore();
            }
        };
        const one = await reads(1);
        expect(one).toBeGreaterThan(5);
        expect(await reads(8)).toBe(one);
    });
});
