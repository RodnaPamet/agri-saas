/**
 * A harvest derives only from the inputs of ITS season (#3504).
 *
 * Owner decision 2026-12-13: a harvest's DERIVATION parents are the input lots
 * CONSUMED on the harvested field after the field's previous harvest and at or
 * before this one. Before the fix every input ever consumed on a field became a
 * parent of every later harvest there, so season 1's seed showed up as an
 * ancestor of season 2's grain and a recall walked across years.
 *
 * Times are the journal entries' `occurredAt` — when the treatment and the
 * harvest HAPPENED, which is what a season is. Boundary:
 *   · a consumption at the SAME instant as this harvest belongs to it;
 *   · a consumption at exactly the previous harvest's instant belongs to the
 *     previous harvest, not this one;
 *   · a field's first harvest takes everything consumed on it up to its instant.
 *
 * Everything goes through the product's own write paths — a field operation
 * marked DONE posts the CONSUMPTION, a HARVEST journal entry mints the lot —
 * so the test reads what a farm would actually get.
 */

import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { makeRequestContext } from '../helpers/make-context';
import { runInTenantContext } from '@/lib/db-context';
import { appendStockTransaction } from '@/lib/inventory/stock-ledger';
import { createLogEntry } from '@/app-layer/usecases/journal';
import { createFieldOperation, markOperationParcel } from '@/app-layer/usecases/field-operation';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `hsw-${randomUUID().slice(0, 8)}`;

interface Farm {
    tenantId: string;
    slug: string;
    ownerId: string;
    locationId: string;
    unitLId: string;
    unitRateId: string;
    produceItemId: string;
}

const farms: Farm[] = [];

async function makeFarm(suffix: string): Promise<Farm> {
    const tenantId = `t-${TAG}-${suffix}`;
    const slug = `${TAG}-${suffix}`;
    await prisma.tenant.create({ data: { id: tenantId, name: tenantId, slug } });
    const email = `${slug}-owner@example.test`;
    const u = await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } });
    await prisma.tenantMembership.create({
        data: { tenantId, userId: u.id, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    const unitL = await prisma.unit.create({ data: { key: `${slug}-l`, name: 'Litre', symbol: 'L', measure: 'VOLUME' } });
    const unitRate = await prisma.unit.create({ data: { key: `${slug}-l-ha`, name: 'L/ha', symbol: 'L/ha', measure: 'RATE' } });
    const unitKg = await prisma.unit.create({ data: { key: `${slug}-kg`, name: 'Kilogram', symbol: 'kg', measure: 'WEIGHT' } });
    const produce = await prisma.item.create({
        data: { tenantId, name: `Wheat ${slug}`, category: 'HARVESTED_PRODUCE', defaultUnitId: unitKg.id },
    });
    const location = await prisma.location.create({ data: { tenantId, name: `Block ${slug}` } });
    const farm = {
        tenantId,
        slug,
        ownerId: u.id,
        locationId: location.id,
        unitLId: unitL.id,
        unitRateId: unitRate.id,
        produceItemId: produce.id,
    };
    farms.push(farm);
    return farm;
}

const ctxOf = (f: Farm) => makeRequestContext('OWNER', { userId: f.ownerId, tenantId: f.tenantId, tenantSlug: f.slug });

async function makeParcel(f: Farm, name: string): Promise<string> {
    const p = await prisma.parcel.create({ data: { tenantId: f.tenantId, locationId: f.locationId, name, areaHa: 2 } });
    return p.id;
}

/** An input product with one stocked lot; returns the LOT id. */
async function makeInputLot(f: Farm, name: string): Promise<{ itemId: string; lotId: string }> {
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

/** Apply `itemId` to `parcelId` as a completed field operation that HAPPENED at `at`. */
async function consumeOn(f: Farm, parcelId: string, itemId: string, at: string): Promise<void> {
    const ctx = ctxOf(f);
    const job = await createFieldOperation(ctx, f.locationId, {
        assigneeUserId: f.ownerId,
        parcelIds: [parcelId],
        productItemId: itemId,
        doseValue: 1,
        doseUnitId: f.unitRateId,
    });
    const line = await prisma.operationParcel.findFirst({ where: { taskId: job.taskId }, select: { id: true } });
    await markOperationParcel(ctx, job.taskId, line!.id, 'DONE', null, undefined, { occurredAt: new Date(at) });
}

/** Record a HARVEST entry from `parcelId` at `at`; returns the harvest lot's DERIVATION parents. */
async function harvest(f: Farm, parcelId: string, at: string, code: string): Promise<string[]> {
    const ctx = ctxOf(f);
    const lotCode = `${code}-${f.slug}`;
    await createLogEntry(ctx, {
        type: 'HARVEST',
        title: `Harvest ${lotCode}`,
        occurredAt: at,
        harvest: { itemId: f.produceItemId, quantity: 100, parcelId, lotCode },
    });
    const lot = await prisma.inventoryLot.findFirst({
        where: { tenantId: f.tenantId, lotCode },
        select: { id: true },
    });
    expect(lot).not.toBeNull();
    const links = await prisma.lotLink.findMany({
        where: { tenantId: f.tenantId, childLotId: lot!.id, type: 'DERIVATION' },
        select: { parentLotId: true },
    });
    return links.map((l) => l.parentLotId).sort();
}

afterAll(async () => {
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
});

describeFn('harvest provenance is bounded by the field’s previous harvest (#3504)', () => {
    test('two seasons on one field, a same-instant boundary, a second field and another farm', async () => {
        const farm = await makeFarm('a');
        const other = await makeFarm('b');

        const field1 = await makeParcel(farm, `F1-${TAG}`);
        const field2 = await makeParcel(farm, `F2-${TAG}`);
        const foreignField = await makeParcel(other, `FX-${TAG}`);

        const seed1 = await makeInputLot(farm, 'SEED1'); // season 1, field 1
        const boundary = await makeInputLot(farm, 'EDGE'); // same instant as harvest 1
        const seed2 = await makeInputLot(farm, 'SEED2'); // season 2, field 1
        const late = await makeInputLot(farm, 'LATE'); // recorded before harvest 2, happened after it
        const field2Input = await makeInputLot(farm, 'F2IN'); // field 2 only
        const foreignInput = await makeInputLot(other, 'FOREIGN'); // the other farm's field

        // ── Season 1 on field 1 ────────────────────────────────────────
        await consumeOn(farm, field1, seed1.itemId, '2025-04-01T08:00:00.000Z');
        await consumeOn(farm, field1, boundary.itemId, '2025-08-01T00:00:00.000Z');

        // A field's FIRST harvest takes everything consumed on it up to its
        // instant — including the consumption at exactly that instant.
        expect(await harvest(farm, field1, '2025-08-01T00:00:00.000Z', 'H1')).toEqual(
            [seed1.lotId, boundary.lotId].sort(),
        );

        // ── Season 2 on field 1, plus noise ────────────────────────────
        await consumeOn(farm, field1, seed2.itemId, '2026-04-01T08:00:00.000Z');
        await consumeOn(farm, field1, late.itemId, '2026-09-01T08:00:00.000Z');
        await consumeOn(farm, field2, field2Input.itemId, '2026-04-02T08:00:00.000Z');
        await consumeOn(other, foreignField, foreignInput.itemId, '2026-04-03T08:00:00.000Z');

        // Harvest 2 derives ONLY from season 2: not season 1's seed, not the
        // input at exactly harvest 1's instant (that one is harvest 1's), not
        // the input that happened after harvest 2, not field 2's, and never
        // the other farm's.
        expect(await harvest(farm, field1, '2026-08-01T00:00:00.000Z', 'H2')).toEqual([seed2.lotId]);

        // Field 2 is untouched by field 1's harvests: its first harvest takes
        // its own input and nothing else.
        expect(await harvest(farm, field2, '2026-08-02T00:00:00.000Z', 'H3')).toEqual([field2Input.lotId]);

        // The other farm's field and harvests never reach this farm: a harvest
        // that names a parcel id it does not own derives from nothing.
        expect(await harvest(other, foreignField, '2026-08-03T00:00:00.000Z', 'HX')).toEqual([foreignInput.lotId]);
        expect(await harvest(farm, foreignField, '2026-08-04T00:00:00.000Z', 'HY')).toEqual([]);
    });
});
