/**
 * Deleting a diary record that moved stock: the delete works and the stock
 * comes back (DB-backed).
 *
 * ## The defect
 *
 * Three foreign keys pointed at `LogEntry` and none of them could survive its
 * deletion. `StockTransaction` and `YieldRecord` declared a composite
 * `ON DELETE SET NULL` over `("logEntryId", "tenantId")`, which nulls the NOT
 * NULL `tenantId` too; `LotLink` declared RESTRICT on a table whose rows can
 * never be removed. So the first entry that had moved stock could not be
 * deleted by any route, and every test of those routes passed because on a
 * farm that has not counted its stock a diary record moves none.
 *
 * ## Why the diary scenarios post their own movement
 *
 * For the same reason. This farm has not counted, so the diary deducts nothing;
 * those tests append the CONSUMPTION the task route would have written, under
 * the key it uses. The journal and harvest scenarios go through the real
 * usecases from end to end.
 *
 * The lots are PRICED and the parcels have an area on purpose: without an area
 * nothing is deducted, and without a price the cost half proves nothing.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import { appendStockTransaction, verifyLotBalances, verifyStockChain } from '@/lib/inventory/stock-ledger';
import { createFieldOperation, markOperationParcel } from '@/app-layer/usecases/field-operation';
import { createLogEntry, deleteLogEntry, updateLogEntry } from '@/app-layer/usecases/journal';
import {
    correctDiaryTreatment,
    deleteDiaryTreatment,
    recordDiaryTreatment,
} from '@/app-layer/usecases/diary-treatment';
import { recordFarmActivity } from '@/app-layer/usecases/farm-activity';
import { correctFarmActivity } from '@/app-layer/usecases/farm-activity-correction';
import { adjustStock, reconcileStockLedger, traceLot } from '@/app-layer/usecases/inventory';
import { findHarvestParents } from '@/app-layer/usecases/harvest-lineage';
import { reverseInputConsumption } from '@/app-layer/usecases/stock-consumption';
import { InventoryRepository } from '@/app-layer/repositories/InventoryRepository';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `stkret-${randomUUID().slice(0, 8)}`;
const DAY = '2026-03-04';
/** Synthetic price, EUR per litre. */
const PRICE = 2.5;

let tenantId = '';
let userId = '';
let unitLId = '';
let unitRateId = '';
let unitKgId = '';
let locationId = '';
let parcelA = '';
let parcelB = '';
let productId = '';
let produceId = '';

const ctx = () => makeRequestContext('OWNER', { userId, tenantId, tenantSlug: `${TAG}-t` });

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    await prisma.$connect();
    const email = `${TAG}@example.test`;
    userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    tenantId = (await prisma.tenant.create({ data: { name: `T ${TAG}`, slug: `${TAG}-t` } })).id;
    await prisma.tenantMembership.create({
        data: { tenantId, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    // The real units and not tagged copies: stock is only deducted when the dose
    // unit is known to convert to the lot's, and yields convert by key too.
    const unit = async (key: string, name: string, measure: 'VOLUME' | 'WEIGHT' | 'RATE') =>
        (await prisma.unit.upsert({ where: { key }, update: {}, create: { key, name, symbol: key, measure } })).id;
    unitLId = await unit('l', 'Litre', 'VOLUME');
    unitRateId = await unit('l-per-ha', 'L/ha', 'RATE');
    unitKgId = await unit('kg', 'Kilogram', 'WEIGHT');
    locationId = (await prisma.location.create({ data: { tenantId, name: `Block ${TAG}` } })).id;
    const mkParcel = async (name: string) =>
        (await prisma.parcel.create({ data: { tenantId, locationId, name: `${name} ${TAG}`, areaHa: 4 } })).id;
    parcelA = await mkParcel('A');
    parcelB = await mkParcel('B');
    productId = (
        await prisma.item.create({
            data: { tenantId, name: `Product ${TAG}`, category: 'FERTILIZER', defaultUnitId: unitLId },
        })
    ).id;
    produceId = (
        await prisma.item.create({
            data: { tenantId, name: `Wheat ${TAG}`, category: 'HARVESTED_PRODUCE', defaultUnitId: unitKgId },
        })
    ).id;
});

afterAll(async () => {
    if (!DB_AVAILABLE) return;
    try {
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            for (const t of ['LotLink', 'StockTransaction', 'YieldRecord', 'InventoryLot']) {
                await tx.$executeRawUnsafe(`DELETE FROM "${t}" WHERE "tenantId" = $1`, tenantId);
            }
        });
    } catch {
        /* globalSetup resets the database */
    }
    await prisma.$disconnect();
});

/** A priced lot with 100 L in it, the only one with stock (FEFO picks it). */
async function pricedLot(): Promise<string> {
    // FEFO must not reach an earlier test's lot.
    await prisma.inventoryLot.updateMany({
        where: { tenantId, itemId: productId, deletedAt: null },
        data: { deletedAt: new Date() },
    });
    const lot = await prisma.inventoryLot.create({
        data: {
            tenantId,
            itemId: productId,
            lotCode: `IN-${randomUUID().slice(0, 8)}`,
            unitId: unitLId,
            unitCostAmount: PRICE,
            unitCostCurrency: 'EUR',
        },
    });
    await runInTenantContext(ctx(), (db) =>
        appendStockTransaction(db, ctx(), { lotId: lot.id, type: 'RECEIPT', quantityDelta: 100, unitId: unitLId }),
    );
    return lot.id;
}

/** Complete a spray task on one parcel; returns the entry the mark wrote. */
async function sprayThroughTask(parcelId: string): Promise<{ taskId: string; lineId: string; entryId: string }> {
    const job = await createFieldOperation(ctx(), locationId, {
        assigneeUserId: userId,
        parcelIds: [parcelId],
        productItemId: productId,
        doseValue: 5, // 5 L/ha over 4 ha = 20 L
        doseUnitId: unitRateId,
    });
    const line = await prisma.operationParcel.findFirstOrThrow({ where: { taskId: job.taskId }, select: { id: true } });
    await markOperationParcel(ctx(), job.taskId, line.id, 'DONE');
    const entry = await prisma.logEntry.findFirstOrThrow({
        where: { tenantId, operationParcelId: line.id },
        select: { id: true },
    });
    return { taskId: job.taskId, lineId: line.id, entryId: entry.id };
}

/** The CONSUMPTION the task route writes, for each line of a diary handle. */
async function consumeForHandle(handle: string, lotId: string): Promise<string[]> {
    const entries = await prisma.logEntry.findMany({
        where: { tenantId, treatmentGroupId: handle },
        select: { id: true, operationParcelId: true },
    });
    for (const e of entries) {
        await runInTenantContext(ctx(), (db) =>
            appendStockTransaction(db, ctx(), {
                lotId,
                type: 'CONSUMPTION',
                quantityDelta: -20,
                unitId: unitLId,
                logEntryId: e.id,
                costAmount: 50,
                costCurrency: 'EUR',
                idempotencyKey: `spray:${e.operationParcelId}`,
            }),
        );
    }
    return entries.map((e) => e.id);
}

const onHand = async (lotId: string) =>
    Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } })).quantityOnHand);

const movements = (lotId: string) =>
    prisma.stockTransaction.findMany({
        where: { tenantId, lotId, type: { not: 'RECEIPT' } },
        orderBy: { createdAt: 'asc' },
    });

/** Net cost over the ledger, which is what the cost rollups sum. */
async function netCost(lotId: string): Promise<number> {
    const r = await prisma.stockTransaction.aggregate({ where: { tenantId, lotId }, _sum: { costAmount: true } });
    return Number(r._sum.costAmount ?? 0);
}

async function expectLedgerHealthy() {
    const [chain, balances] = await runInTenantContext(ctx(), async (db) => [
        await verifyStockChain(db, tenantId),
        await verifyLotBalances(db, tenantId),
    ]);
    expect(chain.valid).toBe(true);
    expect(balances).toMatchObject({ healthy: true, drift: [], negative: [] });
}

/** Delete one line's entry and put the line back to PENDING. */
async function putBack(handle: string, parcelId: string): Promise<{ id: string; taskId: string }> {
    const line = await prisma.operationParcel.findFirstOrThrow({
        where: { tenantId, parcelId, task: { treatmentGroupId: handle } },
        select: { id: true, taskId: true },
    });
    const entry = await prisma.logEntry.findFirstOrThrow({ where: { tenantId, operationParcelId: line.id } });
    await deleteLogEntry(ctx(), entry.id);
    await markOperationParcel(ctx(), line.taskId, line.id, 'PENDING');
    return line;
}

/** Entries whose line is gone: what a delete that missed one leaves behind. */
const orphanCount = () =>
    prisma.logEntry.count({
        where: { tenantId, operationParcelId: null, type: { in: ['INPUT_APPLICATION', 'ACTIVITY'] } },
    });

/** Hold an advisory lock from another session; returns the release. */
async function holdLock(key: string): Promise<() => Promise<void>> {
    let release!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    let held!: () => void;
    const taken = new Promise<void>((r) => { held = r; });
    const session = prisma.$transaction(
        async (tx) => {
            await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', key);
            held();
            await released;
        },
        { timeout: 30_000 },
    );
    await taken;
    return async () => {
        release();
        await session;
    };
}

/** Until `n` sessions of this database wait for a lock. */
async function untilWaiting(n: number): Promise<void> {
    for (let i = 0; i < 100; i++) {
        const [row] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        if (row.n >= n) return;
        await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`fewer than ${n} sessions are waiting for a lock`);
}

describeFn('deleting a diary record that moved stock (DB-backed)', () => {
    it('a journal entry with a consumption: the entry goes, the stock and its cost come back', async () => {
        const lotId = await pricedLot();
        const { entryId } = await sprayThroughTask(parcelA);
        expect(await onHand(lotId)).toBe(80);
        expect(await netCost(lotId)).toBe(50);

        await deleteLogEntry(ctx(), entryId);

        expect(await prisma.logEntry.findUnique({ where: { id: entryId } })).toBeNull();
        expect(await onHand(lotId)).toBe(100);
        expect(await netCost(lotId)).toBe(0);

        const [original, reversal, ...rest] = await movements(lotId);
        expect(rest).toEqual([]);
        expect(reversal).toMatchObject({
            type: 'CONSUMPTION',
            unitId: original.unitId,
            costCurrency: 'EUR',
            occurredAt: original.occurredAt,
            // History, not a pointer: the entry is gone and both rows say
            // which one it was.
            logEntryId: entryId,
            idempotencyKey: `spray-rev:${original.id}`,
        });
        expect(original.logEntryId).toBe(entryId);
        expect(Number(reversal.quantityDelta)).toBe(20);
        expect(Number(reversal.costAmount)).toBe(-50);
        await expectLedgerHealthy();
    });

    it('a diary treatment whose lines moved stock: every line comes back', async () => {
        const lotId = await pricedLot();
        const handle = `del-${randomUUID()}`;
        await recordDiaryTreatment(ctx(), {
            kind: 'SPRAY',
            occurredOn: DAY,
            parcelIds: [parcelA, parcelB],
            productItemId: productId,
            doseValue: 5,
            doseUnitId: unitRateId,
            title: `Spray ${TAG}`,
        }, handle);
        const entryIds = await consumeForHandle(handle, lotId);
        expect(entryIds).toHaveLength(2);
        expect(await onHand(lotId)).toBe(60);

        await deleteDiaryTreatment(ctx(), handle);

        expect(await prisma.logEntry.count({ where: { id: { in: entryIds } } })).toBe(0);
        expect(await onHand(lotId)).toBe(100);
        expect(await netCost(lotId)).toBe(0);
        await expectLedgerHealthy();
    });

    it('a parcel dropped in a treatment correction: only its share comes back', async () => {
        const lotId = await pricedLot();
        const handle = `cor-${randomUUID()}`;
        await recordDiaryTreatment(ctx(), {
            kind: 'SPRAY',
            occurredOn: DAY,
            parcelIds: [parcelA, parcelB],
            productItemId: productId,
            doseValue: 5,
            doseUnitId: unitRateId,
            title: `Spray ${TAG}`,
        }, handle);
        await consumeForHandle(handle, lotId);

        await correctDiaryTreatment(ctx(), handle, { parcels: [{ parcelId: parcelA, treatedAreaHa: null }] });

        expect(await prisma.logEntry.count({ where: { tenantId, treatmentGroupId: handle } })).toBe(1);
        expect(await onHand(lotId)).toBe(80);
        expect(await netCost(lotId)).toBe(50);
        await expectLedgerHealthy();
    });

    it('a parcel dropped in an activity correction: only its share comes back', async () => {
        const lotId = await pricedLot();
        const handle = `act-${randomUUID()}`;
        await recordFarmActivity(ctx(), { kind: 'PRUNE', occurredOn: DAY, parcelIds: [parcelA, parcelB] }, handle);
        await consumeForHandle(handle, lotId);
        expect(await onHand(lotId)).toBe(60);

        await correctFarmActivity(ctx(), handle, { parcelIds: [parcelA] });

        expect(await prisma.logEntry.count({ where: { tenantId, treatmentGroupId: handle } })).toBe(1);
        expect(await onHand(lotId)).toBe(80);
        await expectLedgerHealthy();
    });

    it('a harvest with a produced lot, genealogy and a yield: no phantom harvest is left', async () => {
        const inputLotId = await pricedLot();
        await sprayThroughTask(parcelA);
        const lotCode = `H-${randomUUID().slice(0, 8)}`;
        const entry = await createLogEntry(ctx(), {
            type: 'HARVEST',
            title: `Harvest ${TAG}`,
            harvest: { itemId: produceId, quantity: 500, parcelId: parcelA, lotCode, recordYield: true },
        });
        const lot = await prisma.inventoryLot.findFirstOrThrow({ where: { tenantId, lotCode } });
        // By parent: earlier cases left inputs on this parcel, so the harvest links those lots too.
        const link = await prisma.lotLink.findFirstOrThrow({
            where: { tenantId, childLotId: lot.id, parentLotId: inputLotId },
        });
        expect(link.logEntryId).toBe(entry.id);
        const yieldRow = await prisma.yieldRecord.findFirstOrThrow({ where: { tenantId, logEntryId: entry.id } });
        expect(Number(yieldRow.grossTonnes)).toBe(0.5);

        await deleteLogEntry(ctx(), entry.id);

        expect(await prisma.logEntry.findUnique({ where: { id: entry.id } })).toBeNull();
        expect(await onHand(lot.id)).toBe(0);
        // The genealogy row is append-only and stays, naming the entry it had.
        expect(await prisma.lotLink.findUnique({ where: { id: link.id } })).toMatchObject({ logEntryId: entry.id });
        // The tonnage was minted BY the entry, so it is retracted with it.
        const yieldAfter = await prisma.yieldRecord.findUniqueOrThrow({ where: { id: yieldRow.id } });
        expect(yieldAfter.deletedAt).not.toBeNull();
        expect(yieldAfter.tenantId).toBe(tenantId);
        await expectLedgerHealthy();

        // The lot is withdrawn, so a recall that starts from the input finds
        // nothing: no renamed `CODE#id`, and no arrow to a lot it left out.
        const trace = await traceLot(ctx(), inputLotId);
        expect(trace.descendants).toEqual([]);
        expect(trace.edges).toEqual([]);
        expect(trace.completeness.downstream.status).toBe('COMPLETE');
    });

    it('a second reversal of the same entry adds nothing', async () => {
        const lotId = await pricedLot();
        const { entryId } = await sprayThroughTask(parcelA);
        const reverse = () =>
            runInTenantContext(ctx(), (db) =>
                reverseInputConsumption(db, ctx(), { logEntryIds: [entryId], reason: 'DIARY_RECORD_DELETED' }),
            );

        expect(await reverse()).toEqual({ movements: 1, lots: [{ lotId, quantity: 20 }] });
        expect(await reverse()).toEqual({ movements: 0, lots: [] });

        expect(await onHand(lotId)).toBe(100);
        expect(await movements(lotId)).toHaveLength(2);
        await expectLedgerHealthy();
    });

    it('a consumption with no price comes back with no price, not with 0', async () => {
        const lotId = await pricedLot();
        await prisma.inventoryLot.update({ where: { id: lotId }, data: { unitCostAmount: null } });
        const { entryId } = await sprayThroughTask(parcelA);

        await deleteLogEntry(ctx(), entryId);

        expect(await onHand(lotId)).toBe(100);
        expect((await movements(lotId)).map((m) => m.costAmount)).toEqual([null, null]);
    });

    it('a parcel marked again after its entry was deleted deducts again', async () => {
        const lotId = await pricedLot();
        const { taskId, lineId, entryId } = await sprayThroughTask(parcelA);
        await deleteLogEntry(ctx(), entryId);
        expect(await onHand(lotId)).toBe(100);

        // The line outlives the entry and its dedup key is spent. Twice, so
        // the second re-application meets the first one's key as well.
        for (let round = 0; round < 2; round++) {
            await markOperationParcel(ctx(), taskId, lineId, 'PENDING');
            const again = await markOperationParcel(ctx(), taskId, lineId, 'DONE');
            expect(await onHand(lotId)).toBe(80);
            await deleteLogEntry(ctx(), again.application!.journalEntryId!);
            expect(await onHand(lotId)).toBe(100);
        }
        expect(await netCost(lotId)).toBe(0);
        await expectLedgerHealthy();
    });

    it('one audit row for the deletion, whatever it moved, and none when nothing moved', async () => {
        const auditOf = (entityId: string) =>
            prisma.auditLog.findMany({ where: { tenantId, action: 'STOCK_RETURNED', entityId } });

        const lotId = await pricedLot();
        const withStock = `aud-${randomUUID()}`;
        const without = `aud-${randomUUID()}`;
        for (const handle of [withStock, without]) {
            await recordDiaryTreatment(ctx(), {
                kind: 'SPRAY',
                occurredOn: DAY,
                parcelIds: [parcelA, parcelB],
                productItemId: productId,
                doseValue: 5,
                doseUnitId: unitRateId,
                title: `Spray ${TAG}`,
            }, handle);
        }
        await consumeForHandle(withStock, lotId);

        await deleteDiaryTreatment(ctx(), withStock);
        await deleteDiaryTreatment(ctx(), without);

        const rows = await auditOf(withStock);
        expect(rows).toHaveLength(1);
        expect(rows[0].detailsJson).toMatchObject({
            data: {
                reason: 'DIARY_RECORD_DELETED',
                consumptionMovements: 2,
                harvestMovements: 0,
                yieldRecords: 0,
                lots: [{ lotId, quantity: 40 }],
            },
        });
        expect(await auditOf(without)).toEqual([]);
    });

    it('the reconciliation the nightly job runs stays green', async () => {
        await pricedLot();
        const { entryId } = await sprayThroughTask(parcelA);
        await deleteLogEntry(ctx(), entryId);
        expect(await reconcileStockLedger(ctx())).toMatchObject({
            valid: true,
            balances: { healthy: true, drift: [], negative: [] },
        });
    });
});

describeFn('a deleted harvest takes its stock back (DB-backed)', () => {
    const harvest = (parcelId: string, lotCode: string, quantity = 500, occurredAt?: string) =>
        createLogEntry(ctx(), {
            type: 'HARVEST',
            title: `Harvest ${TAG}`,
            ...(occurredAt ? { occurredAt } : {}),
            harvest: { itemId: produceId, quantity, parcelId, lotCode },
        } as Parameters<typeof createLogEntry>[1]);
    const lotOf = (entryId: string) =>
        prisma.stockTransaction
            .findFirstOrThrow({ where: { tenantId, logEntryId: entryId, type: 'HARVEST_IN' } })
            .then((t) => prisma.inventoryLot.findUniqueOrThrow({ where: { id: t.lotId } }));

    /** Refused, with the entry, its stock and its lot exactly as they were. */
    async function expectStays(entryId: string, lotId: string) {
        const before = [await onHand(lotId), (await movements(lotId)).length];
        await expect(deleteLogEntry(ctx(), entryId)).rejects.toMatchObject({
            code: 'JOURNAL_HARVEST_HAS_LOT', status: 409, details: { lotId },
        });
        expect([await onHand(lotId), (await movements(lotId)).length]).toEqual(before);
        expect(await prisma.logEntry.count({ where: { id: entryId } })).toBe(1);
        expect((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } })).deletedAt).toBeNull();
        await expectLedgerHealthy();
    }

    // Changed 2026-12-25. These three pinned a deletion that took back what was
    // left and kept the lot. The stock came out right and the trace did not: a
    // recall starts from grain that left the farm, and with the entry gone no
    // later correction reaches its lot, and the field's next harvest reaches
    // back past it (`takeBackHarvest`).
    it.each([['some', 300], ['all', 500]])('refuses a harvest when %s of it was sold', async (_what, sold) => {
        const entry = await harvest(parcelB, `S-${randomUUID().slice(0, 8)}`);
        const lot = await lotOf(entry.id);
        // The one way the product has to say it: a correction with a reason.
        await adjustStock(ctx(), lot.id, -sold, 'продадено на мелницата');
        await expectStays(entry.id, lot.id);
    });

    // 300 went to the mill, though the corrections add up to +100.
    it('refuses it too when a larger correction upwards came before the sale', async () => {
        const entry = await harvest(parcelB, `N-${randomUUID().slice(0, 8)}`);
        const lot = await lotOf(entry.id);
        await adjustStock(ctx(), lot.id, 400, 'още едно ремарке');
        await adjustStock(ctx(), lot.id, -300, 'продадено на мелницата');
        await expectStays(entry.id, lot.id);
    });

    it('a correction downwards that was put back is no sale: the harvest goes with its stock', async () => {
        const entry = await harvest(parcelB, `U-${randomUUID().slice(0, 8)}`);
        const lot = await lotOf(entry.id);
        await adjustStock(ctx(), lot.id, -80, 'грешка');
        await adjustStock(ctx(), lot.id, 80, 'връщам грешката');
        await deleteLogEntry(ctx(), entry.id);
        expect(await onHand(lot.id)).toBe(0);
        expect((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lot.id } })).deletedAt).not.toBeNull();
        await expectLedgerHealthy();
    });

    it('refuses a harvest another lot was derived from, and the trace still passes through', async () => {
        const entry = await harvest(parcelB, `P-${randomUUID().slice(0, 8)}`);
        const lot = await lotOf(entry.id);
        const next = await createLogEntry(ctx(), {
            type: 'HARVEST',
            title: `Harvest ${TAG}`,
            harvest: { itemId: produceId, quantity: 10, lotCode: `C-${randomUUID().slice(0, 8)}`, sourceLotIds: [lot.id] },
        });
        const child = await lotOf(next.id);
        await expectStays(entry.id, lot.id);
        expect((await traceLot(ctx(), child.id)).ancestors.map((a) => a.id)).toEqual([lot.id]);
        // The child deleted, nothing rests on the parent any more.
        await deleteLogEntry(ctx(), next.id);
        await deleteLogEntry(ctx(), entry.id);
        expect(await onHand(lot.id)).toBe(0);
        await expectLedgerHealthy();
    });

    it('archives the empty lot and frees its code for the same harvest typed again', async () => {
        const lotCode = `R-${randomUUID().slice(0, 8)}`;
        const wrong = await harvest(parcelB, lotCode, 5000);
        const wrongLot = await lotOf(wrong.id);
        await deleteLogEntry(ctx(), wrong.id);
        expect((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: wrongLot.id } })).deletedAt).not.toBeNull();

        const right = await harvest(parcelB, lotCode, 500);

        const rightLot = await lotOf(right.id);
        expect(rightLot.id).not.toBe(wrongLot.id);
        expect(rightLot.lotCode).toBe(lotCode);
        expect(Number(rightLot.quantityOnHand)).toBe(500);
    });
});

describeFn('a returned consumption leaves no trace of use (DB-backed)', () => {
    /** Reversed while the entry is still there, which is the case the netting is for. */
    async function reversedSpray() {
        const lotId = await pricedLot();
        const { entryId } = await sprayThroughTask(parcelA);
        const fields = () =>
            runInTenantContext(ctx(), (db) => InventoryRepository.findConsumptionFields(db, ctx(), [lotId], lotId)).then((r) => r.pairs);
        const parents = () =>
            runInTenantContext(ctx(), (db) =>
                findHarvestParents(db, ctx(), {
                    parcelId: parcelA,
                    itemId: produceId,
                    harvestedAt: new Date(Date.now() + 60_000),
                }),
            ).then((r) => r.lotIds.includes(lotId));
        return { lotId, entryId, fields, parents };
    }

    it('the lot no longer names the field, and a harvest no longer derives from it', async () => {
        const { lotId, entryId, fields, parents } = await reversedSpray();
        // The control: before the reversal both reads do find it.
        expect(await fields()).toEqual([{ lotId, parcelId: parcelA, withoutEntry: false }]);
        expect(await parents()).toBe(true);

        await runInTenantContext(ctx(), (db) =>
            reverseInputConsumption(db, ctx(), { logEntryIds: [entryId], reason: 'DIARY_RECORD_DELETED' }),
        );

        expect(await fields()).toEqual([]);
        expect(await parents()).toBe(false);
    });
});

describeFn('a treatment whose line was marked in Задачи (DB-backed)', () => {
    const sprayInput = () => ({
        kind: 'SPRAY' as const,
        occurredOn: DAY,
        parcelIds: [parcelA, parcelB],
        productItemId: productId,
        doseValue: 5,
        doseUnitId: unitRateId,
        title: `Spray ${TAG}`,
    });

    it('the entry carries a group id of its own, and goes with the treatment all the same', async () => {
        const lotId = await pricedLot();
        const handle = `mix-${randomUUID()}`;
        const job = await createFieldOperation(
            ctx(),
            locationId,
            {
                assigneeUserId: userId,
                parcelIds: [parcelA, parcelB],
                productItemId: productId,
                doseValue: 5,
                doseUnitId: unitRateId,
            },
            undefined,
            { treatmentGroupId: handle },
        );
        const lines = await prisma.operationParcel.findMany({ where: { taskId: job.taskId }, select: { id: true } });
        const [inDiary, inTasks] = lines.map((l) => l.id);
        await markOperationParcel(ctx(), job.taskId, inDiary, 'DONE', null, undefined, {
            recordedInDiary: true,
            treatmentGroupId: handle,
        });
        await markOperationParcel(ctx(), job.taskId, inTasks, 'DONE');
        const entries = await prisma.logEntry.findMany({
            where: { tenantId, operationParcelId: { in: [inDiary, inTasks] } },
            select: { id: true, operationParcelId: true, treatmentGroupId: true },
        });
        // The control: only one of the two answers to the handle.
        expect(entries.filter((e) => e.treatmentGroupId === handle).map((e) => e.operationParcelId)).toEqual([inDiary]);
        expect(await onHand(lotId)).toBe(80);

        await deleteDiaryTreatment(ctx(), handle);

        expect(await prisma.logEntry.count({ where: { id: { in: entries.map((e) => e.id) } } })).toBe(0);
        expect(await onHand(lotId)).toBe(100);
        expect(await netCost(lotId)).toBe(0);
        await expectLedgerHealthy();
    });

    it('a diary line put back and completed again from Задачи comes back too', async () => {
        const lotId = await pricedLot();
        const handle = `redo-${randomUUID()}`;
        await recordDiaryTreatment(ctx(), sprayInput(), handle);
        const { id: lineId, taskId } = await putBack(handle, parcelB);
        await markOperationParcel(ctx(), taskId, lineId, 'DONE');
        expect(await onHand(lotId)).toBe(80);
        const again = await prisma.logEntry.findFirstOrThrow({ where: { tenantId, operationParcelId: lineId } });

        await deleteDiaryTreatment(ctx(), handle);

        expect(await prisma.logEntry.findUnique({ where: { id: again.id } })).toBeNull();
        expect(await onHand(lotId)).toBe(100);
        await expectLedgerHealthy();
    });

    it('a correction that drops a line waits for the mark in progress on it', async () => {
        const lotId = await pricedLot();
        const handle = `race-${randomUUID()}`;
        await recordDiaryTreatment(ctx(), sprayInput(), handle);
        const { id: lineId, taskId } = await putBack(handle, parcelB);
        const orphans = await orphanCount();

        // The mark stops at the stock lock with its line already written.
        const release = await holdLock(`stock:${tenantId}`);
        const mark = markOperationParcel(ctx(), taskId, lineId, 'DONE');
        await untilWaiting(1);
        const correct = correctDiaryTreatment(ctx(), handle, { parcels: [{ parcelId: parcelA, treatedAreaHa: null }] });
        await untilWaiting(2);
        await release();
        await Promise.all([mark, correct]);

        expect(await orphanCount()).toBe(orphans);
        expect(await onHand(lotId)).toBe(100);
        await expectLedgerHealthy();
    });

    it('an activity correction that drops a line waits for the mark in progress on it', async () => {
        const handle = `racea-${randomUUID()}`;
        await recordFarmActivity(ctx(), { kind: 'PRUNE', occurredOn: DAY, parcelIds: [parcelA, parcelB] }, handle);
        const { id: lineId, taskId } = await putBack(handle, parcelB);
        const orphans = await orphanCount();

        // No product, so nothing takes the stock lock: the mark stops at the
        // audit chain's, its line already written.
        const release = await holdLock(tenantId);
        const mark = markOperationParcel(ctx(), taskId, lineId, 'DONE');
        await untilWaiting(1);
        const correct = correctFarmActivity(ctx(), handle, { parcelIds: [parcelA] });
        await untilWaiting(2);
        await release();
        await Promise.all([mark, correct]);

        expect(await orphanCount()).toBe(orphans);
    });
});

describeFn('one lock order: two writers never wait for each other (DB-backed)', () => {
    /** Runs both at once, `rounds` times, and lists what failed. */
    async function failuresOf(rounds: number, pair: () => Promise<[() => Promise<unknown>, () => Promise<unknown>]>) {
        const failed: string[] = [];
        for (let i = 0; i < rounds; i++) {
            const [a, b] = await pair();
            for (const r of await Promise.allSettled([a(), b()])) {
                if (r.status === 'rejected') failed.push(`round ${i}: ${String(r.reason).replace(/\s+/g, ' ').slice(0, 160)}`);
            }
        }
        return failed;
    }

    it('a delete beside a mark on another task', async () => {
        const lotId = await pricedLot();
        const failed = await failuresOf(12, async () => {
            const { entryId } = await sprayThroughTask(parcelA);
            const other = await createFieldOperation(ctx(), locationId, {
                assigneeUserId: userId,
                parcelIds: [parcelB],
                productItemId: productId,
                doseValue: 0.25, // 1 L a round, so the lot outlasts them all
                doseUnitId: unitRateId,
            });
            const line = await prisma.operationParcel.findFirstOrThrow({ where: { taskId: other.taskId } });
            return [
                () => deleteLogEntry(ctx(), entryId),
                () => markOperationParcel(ctx(), other.taskId, line.id, 'DONE'),
            ];
        });
        expect(failed).toEqual([]);
        expect(await onHand(lotId)).toBe(88);
        await expectLedgerHealthy();
    }, 120_000);

    it('an edit that arrives while its entry is being deleted waits for the entry, not for the audit lock', async () => {
        const lotId = await pricedLot();
        const { entryId } = await sprayThroughTask(parcelA);
        // The delete has done its work and waits to write its audit row. An
        // edit that could still take the entry would then hold what the delete
        // needs next, while waiting for what the delete gets first.
        const release = await holdLock(tenantId);
        const deleted = deleteLogEntry(ctx(), entryId);
        await untilWaiting(1);
        const edited = updateLogEntry(ctx(), entryId, { title: `Edited ${TAG}` });
        await untilWaiting(2);
        await release();

        const [d, e] = await Promise.allSettled([deleted, edited]);
        expect(d.status).toBe('fulfilled');
        expect(e.status).toBe('rejected');
        expect(String((e as PromiseRejectedResult).reason)).not.toMatch(/40P01|deadlock/i);
        expect(await onHand(lotId)).toBe(100);
        await expectLedgerHealthy();
    });

    it('a harvest being recorded beside a stock adjustment', async () => {
        const lotId = await pricedLot();
        const failed = await failuresOf(12, async () => [
            () =>
                createLogEntry(ctx(), {
                    type: 'HARVEST',
                    title: `Harvest ${TAG}`,
                    harvest: { itemId: produceId, quantity: 10, parcelId: parcelB, lotCode: `L-${randomUUID().slice(0, 8)}` },
                }),
            () => adjustStock(ctx(), lotId, -1, 'count'),
        ]);
        expect(failed).toEqual([]);
        expect(await onHand(lotId)).toBe(88);
        await expectLedgerHealthy();
    }, 120_000);
});

describeFn('the schema a deleted entry relies on (DB-backed)', () => {
    it('neither append-only table holds a key to LogEntry, and both keep the column and an index on it', async () => {
        const keys = await prisma.$queryRawUnsafe<Array<{ t: string; def: string }>>(
            `SELECT conrelid::regclass::text AS t, pg_get_constraintdef(oid) AS def
               FROM pg_constraint WHERE contype = 'f' AND confrelid = '"LogEntry"'::regclass`,
        );
        // The control: the read does see the keys that remain.
        expect(keys.length).toBeGreaterThan(1);
        expect(keys.filter((k) => /StockTransaction|LotLink/.test(k.t))).toEqual([]);
        // Only the pointer is nulled. Bare SET NULL would null tenantId too.
        expect(keys.find((k) => k.t.includes('YieldRecord'))?.def).toMatch(/ON DELETE SET NULL \("logEntryId"\)/);

        for (const table of ['StockTransaction', 'LotLink']) {
            const idx = await prisma.$queryRawUnsafe<unknown[]>(
                `SELECT 1 FROM pg_indexes WHERE tablename = $1 AND indexdef LIKE '%"logEntryId"%'`, table,
            );
            expect(idx.length).toBeGreaterThan(0);
        }
    });

    it('both tables are still append-only', async () => {
        const lotId = await pricedLot();
        await expect(
            prisma.$executeRawUnsafe(`UPDATE "StockTransaction" SET "reason" = 'x' WHERE "lotId" = $1`, lotId),
        ).rejects.toThrow(/IMMUTABLE_STOCK_LEDGER/);
        await expect(
            prisma.$executeRawUnsafe(`DELETE FROM "StockTransaction" WHERE "lotId" = $1`, lotId),
        ).rejects.toThrow(/IMMUTABLE_STOCK_LEDGER/);
        const triggers = await prisma.$queryRawUnsafe<Array<{ t: string }>>(
            `SELECT DISTINCT tgrelid::regclass::text AS t FROM pg_trigger
              WHERE NOT tgisinternal AND tgenabled = 'O'
                AND tgrelid IN ('"StockTransaction"'::regclass, '"LotLink"'::regclass)`,
        );
        expect(triggers.map((r) => r.t).sort()).toEqual(['"LotLink"', '"StockTransaction"']);
    });
});
