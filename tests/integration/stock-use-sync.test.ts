/**
 * The ledger follows the record (DB-backed): complete, correct, un-mark, delete
 * and late delivery, through the usecases the app calls.
 *
 * One rule holds after every step: what left a product's lots is exactly what
 * the current records say was used, once each. The last two suites hold it under
 * writers that run at the same time and over random sequences of steps.
 *
 * Every product is new to its test, so no test sees another one's lots. The
 * units are the catalogue's own and the parcels have an area: without either
 * nothing is deducted, and the test would pass for the wrong reason.
 */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import fc from 'fast-check';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { catalogUnitId } from '../helpers/catalog-units';
import { runInTenantContext } from '@/lib/db-context';
import { verifyLotBalances, verifyStockChain } from '@/lib/inventory/stock-ledger';
import { createFieldOperation, markOperationParcel } from '@/app-layer/usecases/field-operation';
import {
    correctDiaryTreatment,
    deleteDiaryTreatment,
    getDiaryTreatment,
    recordDiaryTreatment,
    type CorrectDiaryTreatmentInput,
} from '@/app-layer/usecases/diary-treatment';
import { deleteLogEntry, getLogEntry } from '@/app-layer/usecases/journal';
import { bulkDeleteTask, deleteTask } from '@/app-layer/usecases/task';
import { createLot, receiveStock } from '@/app-layer/usecases/inventory';
import { previewStockUse } from '@/app-layer/usecases/stock-use-preview';
import { receiveDelivery } from '@/app-layer/usecases/stock-receipt';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `stksync-${randomUUID().slice(0, 8)}`;
const DAY = '2026-03-04';
/** Synthetic price, EUR per litre. */
const PRICE = 2.5;

let tenantId = '';
let userId = '';
let locationId = '';
let parcelA = '';
let parcelB = '';
let parcelC = '';
const units: Record<string, string> = {};

const ctx = () => makeRequestContext('OWNER', { userId, tenantId, tenantSlug: `${TAG}-t` });

/** The day the farm counts its stock from; null = the diary does not deduct. */
const startDay = (day: string | null) =>
    prisma.tenant.update({ where: { id: tenantId }, data: { stockUseFrom: day ? new Date(`${day}T00:00:00Z`) : null } });

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    const email = `${TAG}@example.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    tenantId = (await prisma.tenant.create({ data: { name: `T ${TAG}`, slug: `${TAG}-t` } })).id;
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    for (const key of ['l', 'ml', 'kg', 'l-per-ha', 'kg-per-ha']) units[key] = await catalogUnitId(prisma, key);
    locationId = (await prisma.location.create({ data: { tenantId, name: `Block ${TAG}` } })).id;
    const mkParcel = async (name: string, areaHa: number) =>
        (await prisma.parcel.create({ data: { tenantId, locationId, name: `${name} ${TAG}`, areaHa } })).id;
    parcelA = await mkParcel('A', 4);
    parcelB = await mkParcel('B', 4);
    parcelC = await mkParcel('C', 2);
});

beforeEach(async () => {
    if (DB_AVAILABLE) await startDay('2026-01-01');
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    try {
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            for (const t of ['LotLink', 'StockTransaction', 'InventoryLot']) {
                await tx.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, tenantId);
            }
        });
    } catch {
        /* globalSetup resets the database */
    }
    await prisma.$disconnect();
});

const newProduct = async (unitKey = 'l') =>
    (
        await prisma.item.create({
            data: {
                tenantId,
                name: `Product ${randomUUID().slice(0, 8)} ${TAG}`,
                category: 'FERTILIZER',
                defaultUnitId: units[unitKey],
            },
        })
    ).id;

/** A delivery of the product through the usecase, 100 at 2.50 EUR unless said. */
const lotOf = async (
    itemId: string,
    over: { quantity?: number; price?: number | null; receivedAt?: string; expiresAt?: string } = {},
) =>
    (
        await createLot(ctx(), {
            itemId,
            lotCode: `L-${randomUUID().slice(0, 8)}`,
            initialQuantity: over.quantity ?? 100,
            unitCostAmount: over.price === undefined ? PRICE : over.price,
            unitCostCurrency: 'EUR',
            receivedAt: over.receivedAt ?? '2026-01-05T08:00:00.000Z',
            expiresAt: over.expiresAt ?? null,
        })
    ).id;

/** 5 L/ha on the given parcels: 20 L on A or B, 10 L on C. */
async function treat(
    itemId: string,
    over: { parcels?: string[]; day?: string; dose?: number; unit?: string; areas?: Record<string, number> } = {},
): Promise<string> {
    const handle = randomUUID();
    await recordDiaryTreatment(
        ctx(),
        {
            kind: 'SPRAY',
            occurredOn: over.day ?? DAY,
            parcelIds: over.parcels ?? [parcelA],
            productItemId: itemId,
            doseValue: over.dose ?? 5,
            doseUnitId: units[over.unit ?? 'l-per-ha'],
            title: `Spray ${TAG}`,
            ...(over.areas
                ? { parcels: Object.entries(over.areas).map(([parcelId, treatedAreaHa]) => ({ parcelId, treatedAreaHa })) }
                : {}),
        },
        handle,
    );
    return handle;
}

async function job(itemId: string, over: { parcels?: string[]; dose?: number; unit?: string } = {}) {
    const { taskId } = await createFieldOperation(ctx(), locationId, {
        assigneeUserId: userId,
        parcelIds: over.parcels ?? [parcelA],
        productItemId: itemId,
        doseValue: over.dose ?? 5,
        doseUnitId: units[over.unit ?? 'l-per-ha'],
    });
    const lines = await prisma.operationParcel.findMany({ where: { taskId }, select: { id: true } });
    return { taskId, lineIds: lines.map((l) => l.id) };
}

const mark = (taskId: string, lineId: string, status: 'DONE' | 'PENDING', day?: string) =>
    markOperationParcel(
        ctx(), taskId, lineId, status, undefined, undefined,
        day ? { occurredAt: new Date(`${day}T09:00:00Z`) } : undefined,
    );

const onHand = async (lotId: string) =>
    Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } })).quantityOnHand);

/** On hand over every lot of the product. */
const balance = async (itemId: string) =>
    Number(
        (await prisma.inventoryLot.aggregate({ where: { tenantId, itemId, deletedAt: null }, _sum: { quantityOnHand: true } }))
            ._sum.quantityOnHand ?? 0,
    );

/** The product's uses that were not given back. */
async function openUses(itemId: string) {
    const all = await prisma.stockTransaction.findMany({
        where: { tenantId, type: 'CONSUMPTION', lot: { itemId } },
        orderBy: { createdAt: 'asc' },
    });
    const back = new Set(
        all.filter((t) => t.idempotencyKey?.startsWith('spray-rev:')).map((t) => t.idempotencyKey!.slice('spray-rev:'.length)),
    );
    return all.filter((t) => !t.idempotencyKey?.startsWith('spray-rev:') && !back.has(t.id));
}

const movementCount = (itemId: string) => prisma.stockTransaction.count({ where: { tenantId, lot: { itemId } } });

const notes = async (handle: string) =>
    (
        await prisma.operationParcel.findMany({
            where: { tenantId, task: { treatmentGroupId: handle } },
            select: { stockNote: true },
        })
    ).map((l) => l.stockNote);

const netCost = async (itemId: string) =>
    Number(
        (await prisma.stockTransaction.aggregate({ where: { tenantId, type: 'CONSUMPTION', lot: { itemId } }, _sum: { costAmount: true } }))
            ._sum.costAmount ?? 0,
    );

async function expectLedgerHealthy() {
    const [chain, balances] = await runInTenantContext(ctx(), async (db) => [
        await verifyStockChain(db, tenantId),
        await verifyLotBalances(db, tenantId),
    ]);
    expect(chain.valid).toBe(true);
    expect(balances).toMatchObject({ drift: [] });
}

const correct = (handle: string, input: CorrectDiaryTreatmentInput, version?: number) =>
    correctDiaryTreatment(ctx(), handle, input, version);

describeFn('what it would take, said before it is saved (#4007)', () => {
    const preview = (itemId: string, over: Partial<Parameters<typeof previewStockUse>[1]> = {}, as = ctx()) =>
        previewStockUse(as, { itemId, doseValue: 5, doseUnitKey: 'l-per-ha', areaHa: 6, day: DAY, ...over });
    /** The cost of what the record really took. */
    const costOf = async (itemId: string) =>
        -Number(
            (await prisma.stockTransaction.aggregate({ where: { tenantId, type: 'CONSUMPTION', lot: { itemId } }, _sum: { costAmount: true } }))
                ._sum.costAmount ?? 0,
        ) || 0;

    it('is what saving then does: over two lots, prices and parcels', async () => {
        const item = await newProduct();
        await lotOf(item, { quantity: 12, price: 2, expiresAt: '2026-06-01T00:00:00.000Z' });
        await lotOf(item, { quantity: 100, price: 3 });
        // 5 L/ha on A (4 ha) and C (2 ha): 30 L, 12 of them off the older lot.
        const said = await preview(item);
        expect(said).toMatchObject({ status: 'DEDUCTED', used: 30, before: 112, after: 82, unit: { key: 'l' }, cost: 78 });
        expect(await balance(item)).toBe(112);

        await treat(item, { parcels: [parcelA, parcelC] });
        expect(await balance(item)).toBe(said.after);
        expect(Math.abs(await costOf(item))).toBe(said.cost);
    });

    it('not enough is said and is what the store shows afterwards', async () => {
        const item = await newProduct();
        await lotOf(item, { quantity: 10 });
        const said = await preview(item, { areaHa: 4 });
        expect(said).toMatchObject({ status: 'SHORT', used: 20, before: 10, after: -10 });
        await treat(item);
        expect(await balance(item)).toBe(-10);
    });

    it('a part without a price has no cost, and never 0', async () => {
        const item = await newProduct();
        await lotOf(item, { quantity: 12, price: null, expiresAt: '2026-06-01T00:00:00.000Z' });
        await lotOf(item, { quantity: 100 });
        expect(await preview(item)).toMatchObject({ status: 'DEDUCTED', used: 30, cost: null });
    });

    it.each([
        ['no lot of it', 'NO_STOCK', async () => undefined, {}],
        ['a dose in a unit the lot is not kept in', 'UNIT_MISMATCH', lotOf, { doseUnitKey: 'kg-per-ha' }],
        ['a day before the count', 'BEFORE_START', lotOf, { day: '2025-12-31' }],
    ] as const)('%s: takes nothing and says why', async (_what, status, stock, over) => {
        const item = await newProduct();
        await stock(item);
        expect(await preview(item, over)).toEqual({
            status, used: null, before: null, after: null, unit: null, cost: null, earlier: null, returned: [],
        });
    });

    it('a farm that does not deduct is told so, whatever is in the store', async () => {
        const item = await newProduct();
        await lotOf(item);
        await startDay(null);
        expect((await preview(item)).status).toBe('DIARY_OFF');
    });

    describe('for a correction, what it has taken goes back first (#4010)', () => {
        /** 5 L/ha on A, which is 4 ha: 20 L of 100, at `PRICE`. */
        const recorded = async () => {
            const item = await newProduct();
            await lotOf(item);
            return { item, handle: await treat(item) };
        };

        it.each<[string, CorrectDiaryTreatmentInput, Partial<Parameters<typeof previewStockUse>[1]>, number]>([
            ['a larger dose', { doseValue: 10 }, { doseValue: 10 }, 60],
            ['a smaller one', { doseValue: 2 }, { doseValue: 2 }, 92],
            ['another day', { occurredOn: '2026-03-10' }, { day: '2026-03-10' }, 80],
            ['nothing of it', {}, {}, 80],
        ])('%s: said as it is then done', async (_what, input, over, left) => {
            const { item, handle } = await recorded();
            const said = await preview(item, { areaHa: 4, ...over, correcting: handle });
            expect(said).toMatchObject({
                status: 'DEDUCTED', used: 100 - left, before: 80, after: left, cost: (100 - left) * PRICE,
                earlier: { used: 20, cost: 20 * PRICE }, returned: [],
            });
            expect(await balance(item)).toBe(80);
            await correct(handle, input);
            expect(await balance(item)).toBe(left);
            expect(await netCost(item)).toBe(said.cost);
        });

        it('another product: the one recorded by mistake comes back, and is named', async () => {
            const { item: wrong, handle } = await recorded();
            const right = await newProduct();
            await lotOf(right, { quantity: 10 });
            const said = await preview(right, { areaHa: 4, correcting: handle });
            const { name } = await prisma.item.findUniqueOrThrow({ where: { id: wrong } });
            expect(said).toMatchObject({ status: 'SHORT', used: 20, before: 10, after: -10, earlier: null });
            expect(said.returned).toEqual([{ product: name, quantity: 20, unit: expect.objectContaining({ key: 'l' }) }]);
            await correct(handle, { productItemId: right });
            expect([await balance(wrong), await balance(right)]).toEqual([100, said.after]);
        });

        it('a product with no stock takes nothing, and what was taken still comes back', async () => {
            const { handle } = await recorded();
            const said = await preview(await newProduct(), { areaHa: 4, correcting: handle });
            expect(said).toMatchObject({ status: 'NO_STOCK', used: null });
            expect(said.returned).toHaveLength(1);
        });

        it('moved to before the count: it comes back, and the count stands', async () => {
            const { item, handle } = await recorded();
            const said = await preview(item, { areaHa: 4, day: '2025-12-31', correcting: handle });
            expect(said).toMatchObject({ status: 'BEFORE_START', used: null, returned: [{ quantity: 20 }] });
            await correct(handle, { occurredOn: '2025-12-31' });
            expect(await balance(item)).toBe(100);
        });

        it('one that was never deducted is as a new one', async () => {
            await startDay(null);
            const { item, handle } = await recorded();
            expect(await preview(item, { areaHa: 4, correcting: handle })).toMatchObject({ status: 'DIARY_OFF', returned: [] });
        });
    });

    it('is for writers, and of the farm\'s own products', async () => {
        const item = await newProduct();
        const reader = makeRequestContext('READER', { userId, tenantId, tenantSlug: `${TAG}-t` });
        await expect(preview(item, {}, reader)).rejects.toMatchObject({ status: 403 });
        const other = makeRequestContext('OWNER', { userId, tenantId: 'another-farm', tenantSlug: 'another' });
        await expect(preview(item, {}, other)).rejects.toThrow();
        await expect(preview('no-such-item')).rejects.toMatchObject({ code: 'PRODUCT_NOT_FOUND' });
    });
});

describeFn('a diary treatment and the store (DB-backed)', () => {
    it('takes the use off the lot, once per parcel, with its cost', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item, { parcels: [parcelA, parcelC] });

        expect(await onHand(lot)).toBe(70);
        expect(await openUses(item)).toHaveLength(2);
        expect(await netCost(item)).toBe(75);
        expect(await notes(handle)).toEqual([null, null]);
        await expectLedgerHealthy();
    });

    it('leaves the store alone when the farm has no start day', async () => {
        await startDay(null);
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);

        expect(await onHand(lot)).toBe(100);
        expect(await notes(handle)).toEqual(['DIARY_OFF']);

        await correct(handle, { doseValue: 10 });
        expect(await onHand(lot)).toBe(100);
        expect(await notes(handle)).toEqual(['DIARY_OFF']);
    });

    it.each<[string, CorrectDiaryTreatmentInput, number]>([
        ['dose', { doseValue: 10 }, 60],
        ['treated area', { parcels: [{ parcelId: '', treatedAreaHa: 1 }] }, 95],
        ['day', { occurredOn: '2026-03-10' }, 80],
    ])('a corrected %s: one use, as the record now reads', async (_what, input, left) => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);

        await correct(handle, {
            ...input,
            ...(input.parcels ? { parcels: input.parcels.map((p) => ({ ...p, parcelId: parcelA })) } : {}),
        });

        expect(await onHand(lot)).toBe(left);
        const uses = await openUses(item);
        expect(uses).toHaveLength(1);
        expect(uses[0].occurredAt.toISOString().slice(0, 10)).toBe(input.occurredOn ?? DAY);
        expect(await netCost(item)).toBe((100 - left) * PRICE);
        await expectLedgerHealthy();
    });

    it('a corrected product: the first one comes back, the second one goes out', async () => {
        const [wrong, right] = [await newProduct(), await newProduct()];
        const [wrongLot, rightLot] = [await lotOf(wrong), await lotOf(right)];
        const handle = await treat(wrong);

        await correct(handle, { productItemId: right });

        expect(await onHand(wrongLot)).toBe(100);
        expect(await onHand(rightLot)).toBe(80);
        expect(await netCost(wrong)).toBe(0);
        await expectLedgerHealthy();
    });

    it('a corrected dose unit the store cannot hold: the use comes back and says why', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);

        await correct(handle, { doseUnitId: units['kg-per-ha'] });

        expect(await onHand(lot)).toBe(100);
        expect(await notes(handle)).toEqual(['UNIT_MISMATCH']);
        await expectLedgerHealthy();
    });

    it('one parcel dropped and another added: the others are not touched', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item, { parcels: [parcelA, parcelB] });
        const before = await openUses(item);

        await correct(handle, {
            parcels: [{ parcelId: parcelA, treatedAreaHa: null }, { parcelId: parcelC, treatedAreaHa: null }],
        });

        expect(await onHand(lot)).toBe(70);
        const after = await openUses(item);
        expect(after).toHaveLength(2);
        expect(after.filter((u) => before.some((b) => b.id === u.id))).toHaveLength(1);
        await expectLedgerHealthy();
    });

    it('several corrections in a row: still one use', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);
        for (const doseValue of [6, 5, 6, 5, 7]) await correct(handle, { doseValue });

        expect(await openUses(item)).toHaveLength(1);
        expect(await onHand(lot)).toBe(72);
        expect(await netCost(item)).toBe(70);
        await expectLedgerHealthy();
    });

    it('a corrected title moves nothing', async () => {
        const item = await newProduct();
        await lotOf(item);
        const handle = await treat(item);
        const before = await movementCount(item);

        await correct(handle, { title: `Renamed ${TAG}` });

        expect(await movementCount(item)).toBe(before);
    });

    it('a correction of an older version is refused and moves nothing', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);
        const before = await movementCount(item);

        await expect(correct(handle, { doseValue: 50 }, 999_999)).rejects.toThrow();

        expect(await movementCount(item)).toBe(before);
        expect(await onHand(lot)).toBe(80);
    });

    it('a deleted treatment gives everything back', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item, { parcels: [parcelA, parcelB, parcelC] });
        expect(await onHand(lot)).toBe(50);

        await deleteDiaryTreatment(ctx(), handle);

        expect(await onHand(lot)).toBe(100);
        expect(await netCost(item)).toBe(0);
        await expectLedgerHealthy();
    });
});

describeFn('a task and the store (DB-backed)', () => {
    it('done, un-marked, done again with another dose and day: one use, and the entry says the same', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const { taskId, lineIds: [lineId] } = await job(item);

        await mark(taskId, lineId, 'DONE', DAY);
        expect(await onHand(lot)).toBe(80);
        await mark(taskId, lineId, 'PENDING');
        expect(await onHand(lot)).toBe(100);

        await prisma.operationParcel.update({ where: { id: lineId }, data: { doseValue: 10 } });
        await mark(taskId, lineId, 'DONE', '2026-03-09');

        expect(await onHand(lot)).toBe(60);
        expect(await openUses(item)).toHaveLength(1);
        const entries = await prisma.logEntry.findMany({
            where: { tenantId, operationParcelId: lineId },
            include: { quantities: true },
        });
        expect(entries).toHaveLength(1);
        expect(entries[0].occurredAt.toISOString().slice(0, 10)).toBe('2026-03-09');
        expect(entries[0].quantities.map((q) => Number(q.value))).toEqual([40]);
        await expectLedgerHealthy();
    });

    it('deducts without a start day, as it always did', async () => {
        await startDay(null);
        const item = await newProduct();
        const lot = await lotOf(item);
        const { taskId, lineIds: [lineId] } = await job(item);
        await mark(taskId, lineId, 'DONE');
        expect(await onHand(lot)).toBe(80);
    });

    it('its journal entry deleted: the use comes back and does not return by itself', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const { taskId, lineIds: [lineId] } = await job(item);
        await mark(taskId, lineId, 'DONE');
        const entry = await prisma.logEntry.findFirstOrThrow({ where: { tenantId, operationParcelId: lineId } });

        await deleteLogEntry(ctx(), entry.id);
        await lotOf(item);

        expect(await onHand(lot)).toBe(100);
        expect(await balance(item)).toBe(200);
        await expectLedgerHealthy();
    });

    it.each(['one', 'several'] as const)('deleted (%s at a time): its uses come back', async (how) => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const jobs = [await job(item, { parcels: [parcelA, parcelC] }), await job(item, { parcels: [parcelB] })];
        for (const j of jobs) for (const l of j.lineIds) await mark(j.taskId, l, 'DONE');
        expect(await onHand(lot)).toBe(50);

        if (how === 'one') for (const j of jobs) await deleteTask(ctx(), j.taskId);
        else await bulkDeleteTask(ctx(), jobs.map((j) => j.taskId));

        expect(await onHand(lot)).toBe(100);
        await expectLedgerHealthy();
    });
});

describeFn('the start day (DB-backed)', () => {
    it('work before it is noted and left alone', async () => {
        await startDay('2026-03-05');
        const item = await newProduct();
        const lot = await lotOf(item);
        const before = await treat(item, { day: '2026-03-04' });
        const onTheDay = await treat(item, { day: '2026-03-05' });

        expect(await notes(before)).toEqual(['BEFORE_START']);
        expect(await notes(onTheDay)).toEqual([null]);
        expect(await onHand(lot)).toBe(80);
    });

    it('a day corrected to before it: the store has it back, the crop keeps the cost', async () => {
        await startDay('2026-03-01');
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);

        await correct(handle, { occurredOn: '2026-02-20' });

        expect(await onHand(lot)).toBe(100);
        expect(await netCost(item)).toBe(50);
        expect(await notes(handle)).toEqual([null]);
    });

    it('a day corrected to after it takes the use off', async () => {
        await startDay('2026-03-05');
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);
        expect(await onHand(lot)).toBe(100);

        await correct(handle, { occurredOn: '2026-03-06' });

        expect(await onHand(lot)).toBe(80);
        expect(await notes(handle)).toEqual([null]);
    });

    it('a use from before a later count: a correction changes its cost, not the store', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);
        await startDay('2026-04-01');

        await correct(handle, { doseValue: 10 });
        expect(await netCost(item)).toBe(100);
        expect(await onHand(lot)).toBe(80);

        const before = await movementCount(item);
        await correct(handle, { doseValue: 10 });
        expect(await movementCount(item)).toBe(before);
        await expectLedgerHealthy();
    });

    it('a use from before a later count: moved to after it, it comes off the store', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);
        await startDay('2026-04-01');

        await correct(handle, { occurredOn: '2026-04-02' });

        // 80 were counted on the shelf, and 20 of them are used after that.
        expect(await onHand(lot)).toBe(60);
        expect(await netCost(item)).toBe(50);
        await expectLedgerHealthy();
    });

    it('a use from before a later count: deleted, its cost goes and the store stays', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);
        await startDay('2026-04-01');

        await deleteDiaryTreatment(ctx(), handle);

        expect(await onHand(lot)).toBe(80);
        expect(await netCost(item)).toBe(0);
        await expectLedgerHealthy();
    });
});

describeFn('quantities, units and lots (DB-backed)', () => {
    it('a partly treated parcel uses its treated area', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        await treat(item, { parcels: [parcelA], areas: { [parcelA]: 1.5 } });
        expect(await onHand(lot)).toBe(92.5);
    });

    it('a lot kept in millilitres takes 20 000 ml and costs the same', async () => {
        const item = await newProduct('ml');
        const lot = await lotOf(item, { quantity: 100_000, price: 0.01 });
        await treat(item);
        expect(await onHand(lot)).toBe(80_000);
        expect(await netCost(item)).toBe(200);
    });

    it('litres used and kilograms in the store: nothing moves', async () => {
        const item = await newProduct('kg');
        const lot = await lotOf(item);
        const handle = await treat(item);
        expect(await onHand(lot)).toBe(100);
        expect(await notes(handle)).toEqual(['UNIT_MISMATCH']);
    });

    it('a lot without a price: the quantity moves, no cost is made up', async () => {
        const item = await newProduct();
        const lot = await lotOf(item, { price: null });
        await treat(item);
        expect(await onHand(lot)).toBe(80);
        expect((await openUses(item))[0].costAmount).toBeNull();
    });

    it('a use over three lots, earliest expiry first, each at its own price', async () => {
        const item = await newProduct();
        const third = await lotOf(item, { quantity: 100, price: 3, expiresAt: '2028-01-01T00:00:00.000Z' });
        const first = await lotOf(item, { quantity: 5, price: 1, expiresAt: '2026-06-01T00:00:00.000Z' });
        const second = await lotOf(item, { quantity: 10, price: 2, expiresAt: '2027-01-01T00:00:00.000Z' });
        const handle = await treat(item);

        expect([await onHand(first), await onHand(second), await onHand(third)]).toEqual([0, 0, 95]);
        expect(await netCost(item)).toBe(5 * 1 + 10 * 2 + 5 * 3);

        // And every part of it comes back.
        await correct(handle, { doseValue: 1 });
        expect([await onHand(first), await onHand(second), await onHand(third)]).toEqual([1, 10, 100]);
        expect(await netCost(item)).toBe(4);
        await expectLedgerHealthy();
    });

    it('more used than there is: the lot goes below zero, and by the right amount', async () => {
        const item = await newProduct();
        const lot = await lotOf(item, { quantity: 15 });
        await treat(item);
        expect(await onHand(lot)).toBe(-5);
        await expectLedgerHealthy();
    });

    it('the warehouse module off: nothing is posted, what was posted can still come back', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const posted = await treat(item);
        await prisma.tenantModuleSettings.upsert({
            where: { tenantId },
            create: { tenantId, enabledModules: ['JOURNAL'] },
            update: { enabledModules: ['JOURNAL'] },
        });
        try {
            const handle = await treat(item);
            expect(await notes(handle)).toEqual(['MODULE_OFF']);
            expect(await onHand(lot)).toBe(80);
            await deleteDiaryTreatment(ctx(), posted);
            expect(await onHand(lot)).toBe(100);
        } finally {
            await prisma.tenantModuleSettings.deleteMany({ where: { tenantId } });
        }
    });
});

describeFn('a delivery typed after the work (DB-backed)', () => {
    it('a new lot settles the uses that waited, and says how many', async () => {
        const item = await newProduct();
        const handle = await treat(item, { parcels: [parcelA, parcelC] });
        expect(await notes(handle)).toEqual(['NO_STOCK', 'NO_STOCK']);

        const key = randomUUID();
        const body = { itemId: item, quantity: 100, unitCostAmount: PRICE, receivedAt: '2026-03-06T08:00:00.000Z' };
        const result = await receiveDelivery(ctx(), body, key);

        expect(result).toMatchObject({ onHandBefore: 0, onHandAfter: 70, settledUses: { count: 2, quantity: 30 } });
        expect(await onHand(result.lot.id)).toBe(70);
        expect(await notes(handle)).toEqual([null, null]);
        expect(await netCost(item)).toBe(75);

        // The same delivery sent again answers the same and moves nothing.
        const moved = await movementCount(item);
        expect(await receiveDelivery(ctx(), body, key)).toEqual(result);
        expect(await movementCount(item)).toBe(moved);
        await expectLedgerHealthy();
    });

    it('settles the waiting uses only, and only of its own product', async () => {
        const [item, other] = [await newProduct(), await newProduct()];
        await treat(item);
        const waiting = await treat(other);
        const lot = await lotOf(item);
        await treat(item);

        expect(await onHand(lot)).toBe(60);
        await lotOf(item);
        expect(await balance(item)).toBe(160);
        expect(await notes(waiting)).toEqual(['NO_STOCK']);
    });

    it('a use on an empty lot is not taken twice when the lot is filled', async () => {
        const item = await newProduct();
        const lot = await lotOf(item, { quantity: 5 });
        await treat(item);
        expect(await onHand(lot)).toBe(-15);

        await receiveStock(ctx(), lot, 40, randomUUID());

        expect(await onHand(lot)).toBe(25);
        expect(await openUses(item)).toHaveLength(1);
    });

    it('a use that could not be posted is settled by more stock in an existing lot', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await withRefusingLedger(() => treat(item));
        expect(await notes(handle)).toEqual(['FAILED']);

        await receiveStock(ctx(), lot, 10, randomUUID());

        expect(await onHand(lot)).toBe(90);
        expect(await notes(handle)).toEqual([null]);
    });
});

/** Every CONSUMPTION of this farm is refused by the database while `run` runs. */
async function withRefusingLedger<T>(run: () => Promise<T>): Promise<T> {
    const name = `refuse_${TAG.replace(/-/g, '_')}`;
    await prisma.$executeRawUnsafe(
        `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $f$
         BEGIN RAISE EXCEPTION 'refused by the test'; END $f$ LANGUAGE plpgsql`,
    );
    await prisma.$executeRawUnsafe(
        `CREATE TRIGGER ${name} BEFORE INSERT ON "StockTransaction" FOR EACH ROW
         WHEN (NEW."tenantId" = '${tenantId}' AND NEW."type" = 'CONSUMPTION') EXECUTE FUNCTION ${name}()`,
    );
    try {
        return await run();
    } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER ${name} ON "StockTransaction"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION ${name}()`);
    }
}

describeFn('the ledger refuses (DB-backed)', () => {
    it('the treatment is recorded without the store, and the next correction repairs it', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await withRefusingLedger(() => treat(item));

        expect(await prisma.logEntry.count({ where: { tenantId, treatmentGroupId: handle } })).toBe(1);
        expect(await notes(handle)).toEqual(['FAILED']);
        expect(await onHand(lot)).toBe(100);

        await correct(handle, { doseValue: 6 });
        expect(await notes(handle)).toEqual([null]);
        expect(await onHand(lot)).toBe(76);
        await expectLedgerHealthy();
    });

    it('a correction is recorded too, and what was on the ledger stays until the repair', async () => {
        const item = await newProduct();
        const lot = await lotOf(item);
        const handle = await treat(item);

        await withRefusingLedger(() => correct(handle, { doseValue: 10 }));
        expect(await onHand(lot)).toBe(80);
        expect(await notes(handle)).toEqual(['FAILED']);

        await correct(handle, { occurredOn: '2026-03-05' });
        expect(await onHand(lot)).toBe(60);
        expect(await openUses(item)).toHaveLength(1);
        await expectLedgerHealthy();
    });
});

describeFn('at the same time (DB-backed)', () => {
    const settled = async (...work: Array<Promise<unknown>>) =>
        (await Promise.allSettled(work))
            .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
            .map((r) => String(r.reason).replace(/\s+/g, ' ').slice(0, 200));

    it('two completions on the last of a lot', async () => {
        const item = await newProduct();
        const lot = await lotOf(item, { quantity: 30 });
        for (let i = 0; i < 8; i++) {
            const [a, b] = [await job(item), await job(item, { parcels: [parcelB] })];
            const before = await onHand(lot);
            expect(await settled(mark(a.taskId, a.lineIds[0], 'DONE'), mark(b.taskId, b.lineIds[0], 'DONE'))).toEqual([]);
            expect(await onHand(lot)).toBe(before - 40);
        }
        await expectLedgerHealthy();
    }, 60_000);

    it('a correction beside a completion of the same product', async () => {
        const item = await newProduct();
        await lotOf(item, { quantity: 1000 });
        const handle = await treat(item);
        let expected = 980;
        for (let i = 0; i < 8; i++) {
            const { taskId, lineIds } = await job(item, { parcels: [parcelB] });
            const doseValue = i % 2 === 0 ? 6 : 5;
            expect(await settled(correct(handle, { doseValue }), mark(taskId, lineIds[0], 'DONE'))).toEqual([]);
            expected += i % 2 === 0 ? -4 - 20 : 4 - 20;
            expect(await balance(item)).toBe(expected);
        }
        await expectLedgerHealthy();
    }, 60_000);

    it('a delivery beside a completion, a correction and a delete', async () => {
        for (let i = 0; i < 8; i++) {
            const item = await newProduct();
            const waiting = await treat(item);
            const doomed = await treat(item, { parcels: [parcelB] });
            const { taskId, lineIds } = await job(item, { parcels: [parcelC] });
            expect(
                await settled(
                    lotOf(item),
                    mark(taskId, lineIds[0], 'DONE'),
                    correct(waiting, { doseValue: 6 }),
                    deleteDiaryTreatment(ctx(), doomed),
                ),
            ).toEqual([]);
            // Whoever came first: 24 L corrected, 10 L completed, 0 deleted.
            const after = await balance(item);
            await lotOf(item, { quantity: 1 });
            expect(await balance(item)).toBe(67);
            // Nothing may be left waiting after both have finished.
            expect(after).toBe(66);
        }
        await expectLedgerHealthy();
    }, 60_000);
});

describeFn('what the store did, read back (DB-backed)', () => {
    const stockOf = async (handle: string) => (await getDiaryTreatment(ctx(), handle))!.stock;
    const litres = expect.objectContaining({ key: 'l' });

    it('a treatment says what it took and from where, its entry says its own share', async () => {
        const itemId = await newProduct();
        const first = await lotOf(itemId, { quantity: 30, expiresAt: '2027-01-01T00:00:00.000Z' });
        const second = await lotOf(itemId, { price: null });
        const handle = await treat(itemId, { parcels: [parcelA, parcelB] });

        const stock = await stockOf(handle);
        expect(stock).toMatchObject({ status: 'DEDUCTED', used: { quantity: 40, unit: litres }, shortBy: null });
        const byLot = Object.fromEntries(stock!.lots.map((l) => [l.lotId, [l.quantity, l.priced]]));
        expect(byLot).toEqual({ [first]: [30, true], [second]: [10, false] });

        const entry = await prisma.logEntry.findFirstOrThrow({ where: { tenantId, operationParcel: { productItemId: itemId } } });
        expect((await getLogEntry(ctx(), entry.id)).stock).toMatchObject({ used: { quantity: 20, unit: litres } });
    });

    it('says how much is missing, until a delivery covers it', async () => {
        const itemId = await newProduct();
        await lotOf(itemId, { quantity: 5 });
        const handle = await treat(itemId);
        expect(await stockOf(handle)).toMatchObject({ status: 'SHORT', used: { quantity: 20 }, shortBy: 15 });

        await lotOf(itemId, { quantity: 50 });
        expect(await stockOf(handle)).toMatchObject({ status: 'DEDUCTED', shortBy: null });
    });

    it('says why nothing was taken', async () => {
        const nowhere = await newProduct();
        expect(await stockOf(await treat(nowhere))).toEqual({ status: 'NO_STOCK', used: null, lots: [], shortBy: null });

        const inKilograms = await newProduct('kg');
        await lotOf(inKilograms);
        expect(await stockOf(await treat(inKilograms))).toMatchObject({ status: 'UNIT_MISMATCH', used: null });
        expect(await stockOf(await treat(inKilograms, { day: '2025-12-20' }))).toMatchObject({ status: 'BEFORE_START' });

        await startDay(null);
        expect(await stockOf(await treat(inKilograms))).toMatchObject({ status: 'DIARY_OFF' });
    });

    it('a use taken back by a correction is not counted', async () => {
        const itemId = await newProduct();
        const lotId = await lotOf(itemId);
        const handle = await treat(itemId);
        await correct(handle, { doseValue: 2 });
        expect(await stockOf(handle)).toMatchObject({ status: 'DEDUCTED', used: { quantity: 8 }, lots: [{ lotId, quantity: 8 }] });
    });
});

describeFn('any sequence of steps (DB-backed)', () => {
    type Step =
        | { do: 'deliver'; quantity: number }
        | { do: 'treat'; parcels: number; dose: number }
        | { do: 'dose'; which: number; dose: number }
        | { do: 'parcels'; which: number; parcels: number }
        | { do: 'delete'; which: number };
    const which = fc.nat({ max: 5 });
    /** A non-empty subset of the three parcels, as bits. */
    const parcels = fc.integer({ min: 1, max: 7 });
    const dose = fc.integer({ min: 1, max: 60 }).map((n) => n / 8);
    const step: fc.Arbitrary<Step> = fc.oneof(
        fc.record({ do: fc.constant('deliver' as const), quantity: fc.integer({ min: 1, max: 40 }) }),
        fc.record({ do: fc.constant('treat' as const), parcels, dose }),
        fc.record({ do: fc.constant('dose' as const), which, dose }),
        fc.record({ do: fc.constant('parcels' as const), which, parcels }),
        fc.record({ do: fc.constant('delete' as const), which }),
    );
    const area = (id: string) => (id === parcelC ? 2 : 4);
    const chosen = (bits: number) => [parcelA, parcelB, parcelC].filter((_, i) => bits & (1 << i));

    it('the store holds what was delivered less what the records say was used', async () => {
        await fc.assert(
            fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 9 }), async (steps) => {
                const item = await newProduct();
                const live: Array<{ handle: string; dose: number; parcels: string[] }> = [];
                let delivered = 0;
                for (const s of steps) {
                    if (s.do === 'deliver') {
                        await lotOf(item, { quantity: s.quantity });
                        delivered += s.quantity;
                    } else if (s.do === 'treat') {
                        const ids = chosen(s.parcels);
                        live.push({ handle: await treat(item, { parcels: ids, dose: s.dose }), dose: s.dose, parcels: ids });
                    } else if (live.length > 0) {
                        const t = live[s.which % live.length];
                        if (s.do === 'dose') {
                            await correct(t.handle, { doseValue: s.dose });
                            t.dose = s.dose;
                        } else if (s.do === 'parcels') {
                            // A correction may not replace every parcel at once.
                            const next = chosen(s.parcels);
                            t.parcels = next.some((id) => t.parcels.includes(id)) ? next : [...next, t.parcels[0]];
                            await correct(t.handle, { parcels: t.parcels.map((parcelId) => ({ parcelId, treatedAreaHa: null })) });
                        } else {
                            await deleteDiaryTreatment(ctx(), t.handle);
                            live.splice(live.indexOf(t), 1);
                        }
                    }
                }
                // Whatever had no lot to come off gets one now.
                await lotOf(item, { quantity: 1 });
                const used = live.reduce((sum, t) => sum + t.dose * t.parcels.reduce((ha, id) => ha + area(id), 0), 0);
                expect(await balance(item)).toBeCloseTo(delivered + 1 - used, 3);
                expect(new Set((await openUses(item)).map((u) => u.logEntryId)).size).toBe(
                    live.reduce((n, t) => n + t.parcels.length, 0),
                );
            }),
            { numRuns: 15 },
        );
        await expectLedgerHealthy();
    }, 180_000);
});
