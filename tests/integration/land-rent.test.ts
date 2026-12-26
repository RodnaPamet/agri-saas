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
import { createLandOwner, deleteLandOwner, listLandOwners, setLandOwnerHeirs, setLandOwnerShares, updateLandOwner } from '@/app-layer/usecases/land-owners';
import { createLandProperty, setLeaseProperties } from '@/app-layer/usecases/land-properties';
import { getOwnerRentRoll, setRentProducePrice } from '@/app-layer/usecases/land-rent';
import { recordLeasePayment } from '@/app-layer/usecases/lease-payment';
import { listTenantLeases } from '@/app-layer/usecases/parcel-lease';
import { getRentRoll } from '@/app-layer/usecases/rent-roll';
import { deleteRentPayout, getRentPayoutReceipt, listRentPayouts, recordRentPayout } from '@/app-layer/usecases/rent-payouts';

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
        await globalPrisma.ownerRentPayout.deleteMany({ where });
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
        // What was paid is worked out before narrowing: 30 of his 60 EUR share, not the filtered lines' own split.
        expect(owner(byLocality, ids.ivan)).toMatchObject({ paidEur: 30, dueEur: 120 });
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

    it('credits an owner with their part of a payment, whatever is filtered or unrecorded', async () => {
        const parcel = await globalPrisma.parcel.findFirstOrThrow({ where: { tenantId: TENANT_A } });
        const season = YEAR + 2;
        const newLease = async (lessorName: string, rentUnit: string | null, propertyIds: string[]) => {
            const { id } = await globalPrisma.parcelLease.create({
                data: { tenantId: TENANT_A, parcelId: parcel.id, lessorName, rentAmount: 100, rentUnit, startDate: new Date(Date.UTC(season, 0, 1)) },
            });
            await setLeaseProperties(A, id, { propertyIds });
            return id;
        };
        const pay = (leaseId: string, amountPaid: number, unit: string) =>
            globalPrisma.leasePayment.create({ data: { tenantId: TENANT_A, leaseId, seasonYear: season, amountPaid, unit, paidAt: new Date() } });
        const prop = async (n: number, locality: string) =>
            (await createLandProperty(A, { cadastralId: `99872-1-${n}`, areaDca: 50, locality })).id;
        const [north, south, half, foreign] = [await prop(1, 'СИНТ-С'), await prop(2, 'СИНТ-Ю'), await prop(3, 'СИНТ-П'), await prop(4, 'СИНТ-Д')];
        const person = async (fullName: string, propertyId: string, denominator: number) => {
            const { id } = await createLandOwner(A, { fullName });
            await setLandOwnerShares(A, id, { shares: [{ propertyId, numerator: 1, denominator }] });
            return id;
        };
        const n = await person('Синт Северов', north, 1);
        const s = await person('Синт Южнов', south, 1);
        const h = await person('Синт Половинов', half, 2);
        await person('Синт Друг', foreign, 1);

        // One contract over two localities, 5,000 EUR each, paid in full.
        const both = await newLease('Синт Двама', '€/дка', [north, south]);
        await pay(both, 10_000, '€/дка');
        // Half of an имот recorded: 2,500 of 5,000 EUR owed to a known person.
        const partial = await newLease('Синт Половин', '€/дка', [half]);
        await pay(partial, 5_000, '€/дка');
        // Paid in kilograms on a euro contract.
        const other = await newLease('Синт Килограми', '€/дка', [foreign]);
        await pay(other, 700, 'кг/дка');

        const all = await getOwnerRentRoll(A, { seasonYear: season });
        expect(owner(all, n)).toMatchObject({ rentEur: 5000, paidEur: 5000, dueEur: 0 });
        expect(owner(all, s)).toMatchObject({ rentEur: 5000, paidEur: 5000, dueEur: 0 });
        expect(owner(all, h)).toMatchObject({ rentEur: 2500, paidEur: 2500, dueEur: 0 });

        // What nobody was credited with is said, with its amount.
        const loose = all.unresolved
            .filter((u) => u.reason === 'PAYMENT_NOT_SHARED')
            .map((u) => [u.lessorName, u.amount, u.unit]);
        expect(loose).toEqual([['Синт Килограми', 700, 'кг/дка']]);
        const incomplete = all.unresolved.filter((u) => u.reason === 'SHARES_INCOMPLETE').map((u) => [u.lessorName, u.paidEur]);
        expect(incomplete).toContainEqual(['Синт Половин', 2500]);

        // Narrowing the page does not change what a person was paid.
        const narrowed = await getOwnerRentRoll(A, { seasonYear: season, locality: 'СИНТ-С' });
        expect(owner(narrowed, n)).toMatchObject({ paidEur: 5000, dueEur: 0 });
        expect(owner(narrowed, s)).toBeUndefined();
        expect(narrowed.unresolved).toEqual([]);
    });

    it('shows another farm nothing', async () => {
        const other = await getOwnerRentRoll(B, { seasonYear: YEAR });
        expect(other.owners).toEqual([]);
        expect(other.options.leases).toEqual([]);
        // Positive control: the same call for the owning farm is not empty.
        expect((await getOwnerRentRoll(A, { seasonYear: YEAR })).owners.length).toBeGreaterThan(0);
    });

    describe('paid out per person', () => {
        const payout = (over: Record<string, unknown> = {}) => ({
            ownerId: ids.ivan, seasonYear: YEAR, amountEur: 0, amountKg: 0, convertedKg: 0,
            method: null, paidAt: '2026-10-01', receivedBy: null, note: null, ...over,
        }) as Parameters<typeof recordRentPayout>[1];
        const refusal = (code: string) => expect.objectContaining({ code });

        it('refuses a payment on a contract the register covers, and says so on the list', async () => {
            await expect(recordLeasePayment(A, ids.leaseEur, { seasonYear: YEAR, amountPaid: 10 } as never))
                .rejects.toEqual(refusal('LEASE_PAID_PER_PERSON'));
            const leases = await listTenantLeases(A);
            expect(leases.find((l) => l.id === ids.leaseEur)?.paidPerPerson).toBe(true);
        });

        it('still takes a payment on a contract outside the register', async () => {
            const parcel = await globalPrisma.parcel.findFirstOrThrow({ where: { tenantId: TENANT_A } });
            const lease = await globalPrisma.parcelLease.create({
                data: { tenantId: TENANT_A, parcelId: parcel.id, lessorName: 'Синт Извън', rentAmount: 20, rentUnit: '€/дка' },
            });
            await recordLeasePayment(A, lease.id, { seasonYear: YEAR, amountPaid: 10 } as never);
            expect((await listTenantLeases(A)).find((l) => l.id === lease.id)?.paidPerPerson).toBe(false);
        });

        it('refuses what the person is not owed, and produce in money with no price', async () => {
            await expect(recordRentPayout(A, payout({ ownerId: ids.petar, amountKg: 5 }))).rejects.toEqual(refusal('RENT_PAYOUT_NO_RENT_IN_KIND'));
            await expect(recordRentPayout(A, payout({ ownerId: ids.georgi, amountEur: 5, method: 'CASH' }))).rejects.toEqual(refusal('RENT_PAYOUT_NO_MONEY_RENT'));
            await expect(recordRentPayout(A, payout({ convertedKg: 5, pricePerTonneEur: 300, method: 'CASH' }))).rejects.toEqual(refusal('RENT_PRICE_NOT_SET'));
            await expect(recordRentPayout(A, payout({ ownerId: 'nobody', amountEur: 5, method: 'CASH' }))).rejects.toEqual(refusal('LAND_OWNER_NOT_FOUND'));
            // Nothing was numbered by a refusal.
            expect(await globalPrisma.ownerRentPayout.count({ where: { tenantId: TENANT_A } })).toBe(0);
        });

        it('counts what was paid, prices produce itself, and keeps the price it was paid at', async () => {
            await setRentProducePrice(A, { seasonYear: YEAR, pricePerTonneEur: 333.33 });
            const paid = await recordRentPayout(A, payout({
                amountEur: 100.55, amountKg: 50.5, convertedKg: 100.1, pricePerTonneEur: 333.33, method: 'BANK', receivedBy: 'Синт Пълномощник', note: '<b>бел</b>',
            }));
            // 0,1001 т × 333,33 = 33,366… EUR
            expect(paid).toMatchObject({ number: 1, convertedEur: 33.37, pricePerTonneEur: 333.33, method: 'BANK', cadastralIds: ['99871.1.1', '99871.1.2'], note: 'бел' });
            const roll = await getOwnerRentRoll(A, { seasonYear: YEAR });
            // 30 EUR shared from the contract + 100,55; the kg settle as kg, whatever they fetched.
            expect(owner(roll, ids.ivan)).toMatchObject({ paidEur: 130.55, dueEur: 19.45, paidKg: 150.6, dueKg: 49.4 });
            expect(owner(roll, ids.petar)).toMatchObject({ paidEur: 15, dueEur: 60 });

            await setRentProducePrice(A, { seasonYear: YEAR, pricePerTonneEur: 500 });
            const receipt = await getRentPayoutReceipt(A, paid.id);
            expect(receipt.payout.convertedEur).toBe(33.37);
            // Both names read back in clear, the owner's through the relation.
            expect(receipt.ownerName).toBe('Синт Иванов');
            expect(receipt.payout.receivedBy).toBe('Синт Пълномощник');
            const raw = await globalPrisma.$queryRaw<Array<{ receivedBy: string }>>`SELECT "receivedBy" FROM "OwnerRentPayout" WHERE id = ${paid.id}`;
            expect(raw[0].receivedBy).not.toContain('Пълномощник');
        });

        it('refuses produce in money at a price changed since it was shown', async () => {
            const before = await globalPrisma.ownerRentPayout.count({ where: { tenantId: TENANT_A } });
            // 500 now; the payer counted the money out at 333,33.
            await expect(recordRentPayout(A, payout({ convertedKg: 5, pricePerTonneEur: 333.33, method: 'CASH' })))
                .rejects.toEqual(refusal('RENT_PRICE_CHANGED'));
            expect(await globalPrisma.ownerRentPayout.count({ where: { tenantId: TENANT_A } })).toBe(before);
        });

        it('counts a whole season\'s payout the same however the page is narrowed', async () => {
            const narrowed = await getOwnerRentRoll(A, { seasonYear: YEAR, leaseId: ids.leaseEur });
            expect(owner(narrowed, ids.ivan)).toMatchObject({ rentEur: 150, paidEur: 130.55, dueEur: 19.45 });
        });

        it('never reuses a removed payout\'s number, and stops counting it', async () => {
            const second = await recordRentPayout(A, payout({ ownerId: ids.ana, amountEur: 60, method: 'CASH' }));
            expect(second.number).toBe(2);
            expect(owner(await getOwnerRentRoll(A, { seasonYear: YEAR }), ids.ana)).toMatchObject({ paidEur: 75, dueEur: 0 });
            await deleteRentPayout(A, second.id);
            expect(owner(await getOwnerRentRoll(A, { seasonYear: YEAR }), ids.ana)).toMatchObject({ paidEur: 15, dueEur: 60 });
            await expect(getRentPayoutReceipt(A, second.id)).rejects.toEqual(refusal('RENT_PAYOUT_NOT_FOUND'));
            expect((await recordRentPayout(A, payout({ ownerId: ids.ana, amountEur: 1, method: 'CASH' }))).number).toBe(3);
        });

        it('numbers two payouts recorded at once apart', async () => {
            const both = await Promise.all([ids.petar, ids.ana].map((ownerId) => recordRentPayout(A, payout({ ownerId, amountEur: 1, method: 'CASH' }))));
            expect(both.map((p) => p.number).sort()).toEqual([4, 5]);
        });

        it('keeps one farm\'s payouts out of another\'s', async () => {
            const [mine] = await listRentPayouts(A, { seasonYear: YEAR, ownerId: ids.ivan });
            expect(mine.ownerId).toBe(ids.ivan);
            expect(await listRentPayouts(B, { seasonYear: YEAR })).toEqual([]);
            await expect(getRentPayoutReceipt(B, mine.id)).rejects.toEqual(refusal('RENT_PAYOUT_NOT_FOUND'));
            await expect(deleteRentPayout(B, mine.id)).rejects.toEqual(refusal('RENT_PAYOUT_NOT_FOUND'));
            await expect(recordRentPayout(B, payout({ amountEur: 5, method: 'CASH' }))).rejects.toEqual(refusal('LAND_OWNER_NOT_FOUND'));
        });

        it('lets a reader read and not record', async () => {
            const reader = makeRequestContext('READER', { tenantId: TENANT_A, userId: USER_ID });
            expect((await listRentPayouts(reader, { seasonYear: YEAR })).length).toBeGreaterThan(0);
            await expect(recordRentPayout(reader, payout({ amountEur: 5, method: 'CASH' }))).rejects.toThrow();
        });

        it('will not remove a person rent was paid to, only one nothing was', async () => {
            await expect(deleteLandOwner(A, ids.ivan)).rejects.toEqual(refusal('LAND_OWNER_HAS_PAYOUTS'));
            const twin = await createLandOwner(A, { fullName: 'Синт Иванов' });
            await deleteLandOwner(A, twin.id);
            const left = (await listLandOwners(A)).map((o) => o.id);
            expect(left).toContain(ids.ivan);
            expect(left).not.toContain(twin.id);
        });

        it('counts what a person was paid before they died to their heirs, and says so', async () => {
            const parcel = await globalPrisma.parcel.findFirstOrThrow({ where: { tenantId: TENANT_A } });
            const lease = await globalPrisma.parcelLease.create({
                data: { tenantId: TENANT_A, parcelId: parcel.id, lessorName: 'Синт Общ', rentAmount: 10, rentUnit: '€/дка' },
            });
            const land = await createLandProperty(A, { cadastralId: '99871-1-9', areaDca: 10 });
            const parent = await createLandOwner(A, { fullName: 'Синт Родител' });
            const child = await createLandOwner(A, { fullName: 'Синт Дете' });
            await setLandOwnerShares(A, parent.id, { shares: [{ propertyId: land.id, numerator: 1, denominator: 1 }] });
            await setLeaseProperties(A, lease.id, { propertyIds: [land.id] });
            await recordRentPayout(A, payout({ ownerId: parent.id, amountEur: 60, method: 'CASH' }));

            await updateLandOwner(A, parent.id, { deceasedAt: '2026-11-01T00:00:00.000Z' });
            await setLandOwnerHeirs(A, parent.id, { heirs: [{ heirId: child.id, numerator: 1, denominator: 1 }] });
            const roll = await getOwnerRentRoll(A, { seasonYear: YEAR });
            expect(owner(roll, parent.id)).toBeUndefined();
            expect(owner(roll, child.id)).toMatchObject({
                rentEur: 100, paidEur: 60, dueEur: 40,
                paidToDeceased: [{ ownerId: parent.id, fullName: 'Синт Родител', eur: 60, kg: 0 }],
            });
        });

        it('leaves nothing owed on a contract once its people are paid to the cent', async () => {
            // The contract's field has no area; its register parcel has 10 дка.
            // Thirds of 100 EUR are 33,33 each: a cent short, and yet settled.
            const parcel = await globalPrisma.parcel.findFirstOrThrow({ where: { tenantId: TENANT_A } });
            const lease = await globalPrisma.parcelLease.create({
                data: { tenantId: TENANT_A, parcelId: parcel.id, lessorName: 'Синт Трима', rentAmount: 10, rentUnit: '€/дка' },
            });
            const land = await createLandProperty(A, { cadastralId: '99871-1-10', areaDca: 10 });
            const three = [];
            for (const n of [1, 2, 3]) {
                const { id } = await createLandOwner(A, { fullName: `Синт Съсобственик ${n}` });
                await setLandOwnerShares(A, id, { shares: [{ propertyId: land.id, numerator: 1, denominator: 3 }] });
                three.push(id);
            }
            await setLeaseProperties(A, lease.id, { propertyIds: [land.id] });
            const row = async () => (await getRentRoll(A, { seasonYear: YEAR })).byLessor.find((l) => l.lessorName === 'Синт Трима');

            await recordRentPayout(A, payout({ ownerId: three[0], amountEur: 33.33, method: 'CASH' }));
            expect(await row()).toMatchObject({ rentTotal: 100, outstanding: 66.67 });
            for (const id of three.slice(1)) await recordRentPayout(A, payout({ ownerId: id, amountEur: 33.33, method: 'CASH' }));
            expect(await row()).toMatchObject({ rentTotal: 100, paid: 100, outstanding: 0 });
        });

        it('records a payment tried again under its key once', async () => {
            const count = () => globalPrisma.ownerRentPayout.count({ where: { tenantId: TENANT_A } });
            const audited = () => globalPrisma.auditLog.count({ where: { tenantId: TENANT_A, action: 'RENT_PAYOUT_RECORDED' } });
            await setRentProducePrice(A, { seasonYear: YEAR, pricePerTonneEur: 500 });
            const payment = payout({ convertedKg: 2, pricePerTonneEur: 500, method: 'CASH' });
            const first = await recordRentPayout(A, payment, 'key-1');
            const [rows, events] = [await count(), await audited()];
            // The price has moved on, and it is still the same payment.
            await setRentProducePrice(A, { seasonYear: YEAR, pricePerTonneEur: 600 });
            expect(await recordRentPayout(A, payment, 'key-1')).toEqual(first);
            expect([await count(), await audited()]).toEqual([rows, events]);

            // Two attempts at once, the first still being written.
            const cash = payout({ amountEur: 1, method: 'CASH' });
            const both = await Promise.all([1, 2].map(() => recordRentPayout(A, cash, 'key-2')));
            expect(both[1].id).toBe(both[0].id);
            expect(await count()).toBe(rows + 1);

            // Removed, it can be recorded again; without a key nothing is matched.
            await deleteRentPayout(A, both[0].id);
            const again = await recordRentPayout(A, cash, 'key-2');
            expect(again.id).not.toBe(both[0].id);
            expect((await recordRentPayout(A, cash)).id).not.toBe(again.id);
            expect(await count()).toBe(rows + 3);
        });

        it('knows a key only on the farm it was sent for', async () => {
            await expect(recordRentPayout(B, payout({ amountEur: 1, method: 'CASH' }), 'key-1'))
                .rejects.toEqual(refusal('LAND_OWNER_NOT_FOUND'));
        });
    });
});
