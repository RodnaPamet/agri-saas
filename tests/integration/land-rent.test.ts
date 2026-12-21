/**
 * «Рента за година» (#3636; owner decisions 2026-12-21), against a real
 * database: a person's rent is the parcel's area × their share read down the
 * heirs × the contract's rate (or the parcel's own); rent in kind stays in kg
 * and is said in EUR only at the farm's typed price; a contract's payments are
 * shared out by rent; what cannot be counted is listed; another farm sees none
 * of it. Synthetic names and numbers only.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { hashForLookup } from '@/lib/security/encryption';
import { createLandOwner, setLandOwnerHeirs, setLandOwnerShares } from '@/app-layer/usecases/land-owners';
import { createLandProperty, setLeaseProperties } from '@/app-layer/usecases/land-properties';
import { getOwnerRentRoll, setRentProducePrice } from '@/app-layer/usecases/land-rent';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `lr-a-${TAG}`;
const TENANT_B = `lr-b-${TAG}`;
const YEAR = 2026;

describe('land rent — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[land-rent] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(TENANT_A).not.toBe(TENANT_B);
    });
});

describeFn('land rent — real database', () => {
    const USER_ID = `lr-user-${TAG}`;
    const A = makeRequestContext('ADMIN', { tenantId: TENANT_A, userId: USER_ID });
    const B = makeRequestContext('ADMIN', { tenantId: TENANT_B, userId: USER_ID });
    const ids = { ivan: '', maria: '', petar: '', ana: '', georgi: '', p1: '', p2: '', p3: '', leaseEur: '', leaseKg: '' };

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        const parcel = await globalPrisma.parcel.create({ data: { tenantId: TENANT_A, locationId: loc.id, name: 'SYNTH-R', areaHa: 5 } });

        ids.p1 = (await createLandProperty(A, { cadastralId: '99871-1-1', areaDca: 10, locality: 'СИНТ-А', landCategory: 'нива' })).id;
        ids.p2 = (await createLandProperty(A, { cadastralId: '99871-1-2', areaDca: 20, locality: 'СИНТ-Б', landCategory: 'нива' })).id;
        ids.p3 = (await createLandProperty(A, { cadastralId: '99871-1-3', locality: 'СИНТ-А' })).id;

        ids.ivan = (await createLandOwner(A, { fullName: 'Синт Иванов' })).id;
        ids.maria = (await createLandOwner(A, { fullName: 'Синт Мариева', deceasedAt: '2020-01-01T00:00:00.000Z' })).id;
        ids.petar = (await createLandOwner(A, { fullName: 'Синт Петров' })).id;
        ids.ana = (await createLandOwner(A, { fullName: 'Синт Анева' })).id;
        ids.georgi = (await createLandOwner(A, { fullName: 'Синт Георгиев', deceasedAt: '2019-01-01T00:00:00.000Z' })).id;

        // P1 whole: Иванов 1/2, Мариева (deceased → Петров 1/2, Анева 1/2) 1/2.
        // P2 HALF only: Иванов 1/4, Георгиев (deceased, no heirs) 1/4.
        await setLandOwnerShares(A, ids.ivan, { shares: [
            { propertyId: ids.p1, numerator: 1, denominator: 2 },
            { propertyId: ids.p2, numerator: 1, denominator: 4 },
        ] });
        await setLandOwnerShares(A, ids.maria, { shares: [{ propertyId: ids.p1, numerator: 1, denominator: 2 }] });
        await setLandOwnerShares(A, ids.georgi, { shares: [{ propertyId: ids.p2, numerator: 1, denominator: 4 }] });
        await setLandOwnerHeirs(A, ids.maria, { heirs: [
            { heirId: ids.petar, numerator: 1, denominator: 2 },
            { heirId: ids.ana, numerator: 1, denominator: 2 },
        ] });

        ids.leaseEur = (await globalPrisma.parcelLease.create({
            data: { tenantId: TENANT_A, parcelId: parcel.id, lessorName: 'Синт ЕООД', rentAmount: 30, rentUnit: '€/дка' },
        })).id;
        ids.leaseKg = (await globalPrisma.parcelLease.create({
            data: { tenantId: TENANT_A, parcelId: parcel.id, lessorName: 'Синт Кооперация', rentAmount: 50, rentUnit: 'кг/дка' },
        })).id;
        await setLeaseProperties(A, ids.leaseEur, { propertyIds: [ids.p1, ids.p3] });
        // P2's own rate, 40 kg, overrides the contract's 50.
        await setLeaseProperties(A, ids.leaseKg, { propertyIds: [ids.p2], rates: [{ propertyId: ids.p2, rentAmount: 40 }] });

        // 60 EUR paid on the EUR contract this season; one last season, not counted.
        await globalPrisma.leasePayment.create({
            data: { tenantId: TENANT_A, leaseId: ids.leaseEur, seasonYear: YEAR, amountPaid: 60, unit: '€/дка', paidAt: new Date() },
        });
        await globalPrisma.leasePayment.create({
            data: { tenantId: TENANT_A, leaseId: ids.leaseEur, seasonYear: YEAR - 1, amountPaid: 999, unit: '€/дка', paidAt: new Date() },
        });
    });

    afterAll(async () => {
        const where = { tenantId: { in: [TENANT_A, TENANT_B] } };
        await globalPrisma.leasePayment.deleteMany({ where });
        await globalPrisma.rentProducePrice.deleteMany({ where });
        await globalPrisma.landOwnerHeir.deleteMany({ where });
        await globalPrisma.landOwnerShare.deleteMany({ where });
        await globalPrisma.landOwner.deleteMany({ where });
        await globalPrisma.leaseProperty.deleteMany({ where });
        await globalPrisma.landProperty.deleteMany({ where });
        await globalPrisma.parcelLease.deleteMany({ where });
        await globalPrisma.parcel.deleteMany({ where });
        await globalPrisma.location.deleteMany({ where });
        await globalPrisma.auditLog.deleteMany({ where }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    const owner = (roll: Awaited<ReturnType<typeof getOwnerRentRoll>>, id: string) => roll.owners.find((o) => o.ownerId === id);

    it('counts each holder, read down the heirs, at the contract\'s rate or the parcel\'s own', async () => {
        const roll = await getOwnerRentRoll(A, { seasonYear: YEAR });
        // Иванов: P1 5 дка × 30 EUR = 150 EUR; P2 5 дка × 40 кг (own rate, not 50) = 200 кг.
        expect(owner(roll, ids.ivan)).toMatchObject({ areaDca: 10, rentEur: 150, rentKg: 200 });
        // Мариева's half of P1 passes to her heirs; she is not on the roll herself.
        expect(owner(roll, ids.petar)).toMatchObject({ areaDca: 2.5, rentEur: 75, rentKg: 0 });
        expect(owner(roll, ids.ana)).toMatchObject({ areaDca: 2.5, rentEur: 75 });
        expect(owner(roll, ids.maria)).toBeUndefined();
        // A deceased owner with no heirs keeps their share, marked.
        expect(owner(roll, ids.georgi)).toMatchObject({ deceased: true, rentKg: 200 });
        expect(roll.totals).toMatchObject({ rentEur: 300, rentKg: 400 });
    });

    it('shares the contract\'s payments for the season out by rent, and says what is due', async () => {
        const roll = await getOwnerRentRoll(A, { seasonYear: YEAR });
        // 60 EUR paid on a 300 EUR contract: Иванов 150/300, Петров and Анева 75/300 each.
        expect(owner(roll, ids.ivan)).toMatchObject({ paidEur: 30, dueEur: 120, paidKg: 0, dueKg: 200 });
        expect(owner(roll, ids.petar)).toMatchObject({ paidEur: 15, dueEur: 60 });
        expect(roll.totals).toMatchObject({ paidEur: 60, dueEur: 240 });
    });

    it('lists what it could not count, never dropping it silently', async () => {
        const roll = await getOwnerRentRoll(A, { seasonYear: YEAR });
        const reasons = roll.unresolved.map((u) => `${u.reason}:${u.cadastralId ?? u.fullName ?? u.lessorName}`).sort();
        expect(reasons).toEqual(
            ['NO_AREA:99871.1.3', 'NO_HEIRS:99871.1.2', 'SHARES_INCOMPLETE:99871.1.2'].sort(),
        );
        expect(roll.unresolved.find((u) => u.reason === 'NO_HEIRS')?.fullName).toBe('Синт Георгиев');
    });

    it('says rent in kind in EUR only at the farm\'s typed price', async () => {
        expect(owner(await getOwnerRentRoll(A, { seasonYear: YEAR }), ids.ivan)?.rentKgInEur).toBeNull();
        await setRentProducePrice(A, { seasonYear: YEAR, pricePerTonneEur: 300 });
        const priced = await getOwnerRentRoll(A, { seasonYear: YEAR });
        expect(priced.producePricePerTonneEur).toBe(300);
        expect(owner(priced, ids.ivan)?.rentKgInEur).toBe(60); // 200 кг at 300 EUR/т
        // Another season has no price.
        expect((await getOwnerRentRoll(A, { seasonYear: YEAR + 1 })).producePricePerTonneEur).toBeNull();
        await setRentProducePrice(A, { seasonYear: YEAR, pricePerTonneEur: null });
        expect((await getOwnerRentRoll(A, { seasonYear: YEAR })).producePricePerTonneEur).toBeNull();
    });

    it('narrows by contract, местност and land category', async () => {
        const byLocality = await getOwnerRentRoll(A, { seasonYear: YEAR, locality: 'СИНТ-А' });
        expect(owner(byLocality, ids.georgi)).toBeUndefined();
        expect(owner(byLocality, ids.ivan)).toMatchObject({ rentEur: 150, rentKg: 0 });
        const byLease = await getOwnerRentRoll(A, { seasonYear: YEAR, leaseId: ids.leaseKg });
        expect(byLease.owners.map((o) => o.ownerId).sort()).toEqual([ids.georgi, ids.ivan].sort());
        // The options come from the whole season, not from the narrowed rows.
        expect(byLocality.options.localities).toEqual(['СИНТ-А', 'СИНТ-Б']);
        expect(byLocality.options.landCategories).toEqual(['нива']);
    });

    it('keeps a parcel\'s own rate when the contract\'s list is saved without rates', async () => {
        await setLeaseProperties(A, ids.leaseKg, { propertyIds: [ids.p2] });
        expect(owner(await getOwnerRentRoll(A, { seasonYear: YEAR }), ids.ivan)?.rentKg).toBe(200);
        // Restating the overrides without it returns the parcel to the contract's 50 кг.
        await setLeaseProperties(A, ids.leaseKg, { propertyIds: [ids.p2], rates: [] });
        expect(owner(await getOwnerRentRoll(A, { seasonYear: YEAR }), ids.ivan)?.rentKg).toBe(250);
        await setLeaseProperties(A, ids.leaseKg, { propertyIds: [ids.p2], rates: [{ propertyId: ids.p2, rentAmount: 40 }] });
    });

    it('shows another farm nothing', async () => {
        const other = await getOwnerRentRoll(B, { seasonYear: YEAR });
        expect(other.owners).toEqual([]);
        expect(other.options.leases).toEqual([]);
        // Positive control: the same call for the owning farm is not empty.
        expect((await getOwnerRentRoll(A, { seasonYear: YEAR })).owners.length).toBeGreaterThan(0);
    });
});
