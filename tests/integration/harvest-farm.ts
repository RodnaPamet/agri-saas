/**
 * A farm that sprays and harvests, for the harvest-lineage suites.
 *
 * Everything goes through the product's own write paths — a field operation
 * marked DONE posts the CONSUMPTION, a HARVEST journal entry mints the lot — so
 * a test reads what a farm would actually get.
 */
import { PrismaClient, Role, MembershipStatus, type FieldOperationType } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { catalogUnitId } from '../helpers/catalog-units';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import { appendStockTransaction } from '@/lib/inventory/stock-ledger';
import { adjustStock } from '@/app-layer/usecases/inventory';
import { createLogEntry } from '@/app-layer/usecases/journal';
import { createFieldOperation, markOperationParcel } from '@/app-layer/usecases/field-operation';

export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
export const describeFn = DB_AVAILABLE ? describe : describe.skip;

export const TAG = `hsw-${randomUUID().slice(0, 8)}`;

export interface Farm {
    tenantId: string;
    slug: string;
    ownerId: string;
    locationId: string;
    unitLId: string;
    unitRateId: string;
    unitKgId: string;
    produceItemId: string;
}

const farms: Farm[] = [];

export async function makeFarm(suffix: string): Promise<Farm> {
    const tenantId = `t-${TAG}-${suffix}`;
    const slug = `${TAG}-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId, slug } });
    const email = `${slug}-owner@example.test`;
    const u = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await prisma.tenantMembership.create({
        data: { tenantId, userId: u.id, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    const unitL = await catalogUnitId(prisma, 'l');
    const unitRate = await catalogUnitId(prisma, 'l-per-ha');
    const unitKg = await catalogUnitId(prisma, 'kg');
    const produce = await prisma.item.create({
        data: { tenantId, name: `Wheat ${slug}`, category: 'HARVESTED_PRODUCE', defaultUnitId: unitKg },
    });
    const location = await prisma.location.create({ data: { tenantId, name: `Block ${slug}` } });
    const farm = {
        tenantId,
        slug,
        ownerId: u.id,
        locationId: location.id,
        unitLId: unitL,
        unitRateId: unitRate,
        unitKgId: unitKg,
        produceItemId: produce.id,
    };
    farms.push(farm);
    return farm;
}

export const ctxOf = (f: Farm) => makeRequestContext('OWNER', { userId: f.ownerId, tenantId: f.tenantId, tenantSlug: f.slug });

export async function makeParcel(f: Farm, name: string): Promise<string> {
    const p = await prisma.parcel.create({ data: { tenantId: f.tenantId, locationId: f.locationId, name, areaHa: 2 } });
    return p.id;
}

/** An input product with one stocked lot; returns the LOT id. */
export async function makeInputLot(f: Farm, name: string): Promise<{ itemId: string; lotId: string }> {
    const item = await prisma.item.create({
        data: { tenantId: f.tenantId, name: `${name} ${f.slug}`, category: 'FERTILIZER', defaultUnitId: f.unitLId },
    });
    const lot = await prisma.inventoryLot.create({
        data: { tenantId: f.tenantId, itemId: item.id, lotCode: `${name}-${f.slug}`, unitId: f.unitLId, quantityOnHand: 0 },
    });
    const ctx = ctxOf(f);
    await runInTenantContext(ctx, (db) =>
        appendStockTransaction(db, ctx, { lotId: lot.id, type: 'RECEIPT', quantityDelta: 1000, unitId: f.unitLId }),
    );
    return { itemId: item.id, lotId: lot.id };
}

/** Plan `itemId` on `parcelId` as a field operation, still to be done. */
export async function planOn(f: Farm, parcelId: string, itemId: string): Promise<{ taskId: string; lineId: string }> {
    const job = await createFieldOperation(ctxOf(f), f.locationId, {
        assigneeUserId: f.ownerId,
        parcelIds: [parcelId],
        productItemId: itemId,
        doseValue: 1,
        doseUnitId: f.unitRateId,
    });
    const line = await prisma.operationParcel.findFirst({ where: { taskId: job.taskId }, select: { id: true } });
    return { taskId: job.taskId, lineId: line!.id };
}

/** Apply `itemId` to `parcelId` as a completed field operation that HAPPENED at `at`. */
export async function consumeOn(
    f: Farm,
    parcelId: string,
    itemId: string,
    at: string,
): Promise<{ taskId: string; lineId: string }> {
    const line = await planOn(f, parcelId, itemId);
    await markOperationParcel(ctxOf(f), line.taskId, line.lineId, 'DONE', null, undefined, { occurredAt: new Date(at) });
    return line;
}

/** A farm activity with no product (e.g. a HARVEST) done on `parcelId` at `at`. */
export async function activityOn(f: Farm, parcelId: string, kind: FieldOperationType, at: string) {
    const job = await createFieldOperation(ctxOf(f), f.locationId, {
        assigneeUserId: f.ownerId,
        parcelIds: [parcelId],
        operationType: kind,
        title: `${kind} ${f.slug}`,
    });
    const line = await prisma.operationParcel.findFirst({ where: { taskId: job.taskId }, select: { id: true } });
    await markOperationParcel(ctxOf(f), job.taskId, line!.id, 'DONE', null, undefined, { occurredAt: new Date(at) });
    return { taskId: job.taskId, lineId: line!.id };
}

/** Record a HARVEST entry; returns the entry and the lot it minted. */
export async function recordHarvest(
    f: Farm,
    at: string,
    code: string,
    harvest: { parcelId?: string; itemId?: string; sourceLotIds?: string[]; recordYield?: boolean } = {},
): Promise<{ entryId: string; lotId: string }> {
    const lotCode = `${code}-${f.slug}`;
    const entry = await createLogEntry(ctxOf(f), {
        type: 'HARVEST',
        title: `Harvest ${lotCode}`,
        occurredAt: at,
        harvest: { itemId: f.produceItemId, quantity: 100, lotCode, ...harvest },
    });
    const lot = await prisma.inventoryLot.findFirst({ where: { tenantId: f.tenantId, lotCode }, select: { id: true } });
    expect(lot).not.toBeNull();
    return { entryId: entry.id, lotId: lot!.id };
}

/**
 * Stock leaving a lot by a sale, the one way a farmer can record it: a negative
 * correction with a reason. Nothing in the product writes a SALE_OUT.
 */
export async function sellFrom(f: Farm, lotId: string, quantity: number): Promise<void> {
    await adjustStock(ctxOf(f), lotId, -quantity, 'продадено на мелницата');
}

export const onHand = async (lotId: string) =>
    Number((await prisma.inventoryLot.findUniqueOrThrow({ where: { id: lotId } })).quantityOnHand);

/** The DERIVATION parents recorded for a harvest lot. */
export async function parentsOf(f: Farm, lotId: string): Promise<string[]> {
    const links = await prisma.lotLink.findMany({
        where: { tenantId: f.tenantId, childLotId: lotId, type: 'DERIVATION' },
        select: { parentLotId: true },
    });
    return links.map((l) => l.parentLotId).sort();
}

/** Record a HARVEST entry from `parcelId` at `at`; returns the harvest lot's DERIVATION parents. */
export async function harvest(f: Farm, parcelId: string, at: string, code: string): Promise<string[]> {
    const { lotId } = await recordHarvest(f, at, code, { parcelId });
    return parentsOf(f, lotId);
}

/** Remove what the append-only triggers keep; globalSetup drops the rest. */
export async function cleanUpFarms(): Promise<void> {
    if (!DB_AVAILABLE) return;
    try {
        await prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            for (const f of farms) {
                await tx.$executeRawUnsafe(`DELETE FROM "LotLink" WHERE "tenantId" = $1`, f.tenantId);
                await tx.$executeRawUnsafe(`DELETE FROM "StockTransaction" WHERE "tenantId" = $1`, f.tenantId);
            }
        });
    } catch {
        /* globalSetup handles reset */
    }
    await prisma.$disconnect();
}
