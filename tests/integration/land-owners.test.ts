/**
 * The «Аренда» owners and heirs register (#3636), against a real database:
 * people encrypted at rest, deed shares that may not exceed a parcel, heirs
 * that may not exceed an estate or loop back, the holders of a parcel read
 * down the chain, likely duplicates flagged, and another farm seeing none of
 * it.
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
import {
    createLandOwner,
    deleteLandOwner,
    getParcelOwners,
    listLandOwners,
    setLandOwnerHeirs,
    setLandOwnerShares,
    updateLandOwner,
} from '@/app-layer/usecases/land-owners';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `lo-a-${TAG}`;
const TENANT_B = `lo-b-${TAG}`;

describe('land owners — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[land-owners] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(TENANT_A).not.toBe(TENANT_B);
    });
});

describeFn('land owners — real database', () => {
    const USER_ID = `lo-user-${TAG}`;
    const A = makeRequestContext('ADMIN', { tenantId: TENANT_A, userId: USER_ID });
    const B = makeRequestContext('ADMIN', { tenantId: TENANT_B, userId: USER_ID });
    let parcelId = '';

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        const parcel = await globalPrisma.parcel.create({
            data: { tenantId: TENANT_A, locationId: loc.id, name: 'SYNTH-1', areaHa: 2 },
        });
        parcelId = parcel.id;
    });

    afterAll(async () => {
        await globalPrisma.landOwnerHeir.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.landOwnerShare.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.landOwner.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.auditLog.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('keeps a person encrypted at rest and reads them back in plain text', async () => {
        const { id } = await createLandOwner(A, { fullName: 'Синт Синтев', address: 'с. Синтово 1', phone: '0000 000 000' });
        const raw = await globalPrisma.$queryRawUnsafe<Array<{ fullName: string; address: string }>>(
            `SELECT "fullName", "address" FROM "LandOwner" WHERE "id" = $1`, id,
        );
        expect(raw).toHaveLength(1);
        expect(raw[0].fullName).toMatch(/^v[12]:/);
        expect(raw[0].address).toMatch(/^v[12]:/);
        const listed = (await listLandOwners(A)).find((o) => o.id === id)!;
        expect(listed.fullName).toBe('Синт Синтев');
        expect(listed.address).toBe('с. Синтово 1');
    });

    it('flags a likely duplicate by name, ignoring case and punctuation, and refuses neither', async () => {
        const one = await createLandOwner(A, { fullName: 'Мария Синтева-Тестова' });
        const two = await createLandOwner(A, { fullName: 'мария  синтева тестова' });
        const owners = await listLandOwners(A);
        expect(owners.find((o) => o.id === one.id)!.possibleDuplicateOf).toEqual([two.id]);
        expect(owners.find((o) => o.id === two.id)!.possibleDuplicateOf).toEqual([one.id]);
        // Control: a different name is not flagged.
        expect(owners.find((o) => o.fullName === 'Синт Синтев')!.possibleDuplicateOf).toEqual([]);
    });

    it('records deed shares and refuses a parcel that would add up to more than the whole', async () => {
        const a = await createLandOwner(A, { fullName: 'Притежател А' });
        const b = await createLandOwner(A, { fullName: 'Притежател Б' });
        await setLandOwnerShares(A, a.id, { shares: [{ parcelId, numerator: 2, denominator: 4 }] });
        await setLandOwnerShares(A, b.id, { shares: [{ parcelId, numerator: 1, denominator: 2 }] });
        // Stored reduced: 2/4 is 1/2.
        const stored = (await listLandOwners(A)).find((o) => o.id === a.id)!.shares;
        expect(stored).toEqual([{ parcelId, parcelName: 'SYNTH-1', numerator: 1, denominator: 2 }]);
        const c = await createLandOwner(A, { fullName: 'Притежател В' });
        await expect(setLandOwnerShares(A, c.id, { shares: [{ parcelId, numerator: 1, denominator: 10 }] }))
            .rejects.toMatchObject({ code: 'LAND_SHARES_EXCEED_PARCEL' });

        // Heirs: A dies; two children take half each of A's half.
        const k1 = await createLandOwner(A, { fullName: 'Наследник 1' });
        const k2 = await createLandOwner(A, { fullName: 'Наследник 2' });
        await expect(setLandOwnerHeirs(A, a.id, { heirs: [{ heirId: k1.id, numerator: 1, denominator: 2 }] }))
            .rejects.toMatchObject({ code: 'LAND_HEIR_OWNER_ALIVE' });
        await updateLandOwner(A, a.id, { deceasedAt: '2025-03-01' });
        await expect(setLandOwnerHeirs(A, a.id, {
            heirs: [{ heirId: k1.id, numerator: 2, denominator: 3 }, { heirId: k2.id, numerator: 2, denominator: 3 }],
        })).rejects.toMatchObject({ code: 'LAND_HEIRS_EXCEED_ESTATE' });
        await setLandOwnerHeirs(A, a.id, {
            heirs: [{ heirId: k1.id, numerator: 1, denominator: 2 }, { heirId: k2.id, numerator: 1, denominator: 2 }],
        });

        const holders = await getParcelOwners(A, parcelId);
        const byName = Object.fromEntries(holders.holders.map((h) => [h.fullName, `${h.numerator}/${h.denominator}`]));
        expect(byName).toEqual({ 'Притежател Б': '1/2', 'Наследник 1': '1/4', 'Наследник 2': '1/4' });
        expect(holders.total).toEqual({ numerator: 1, denominator: 1 });
        expect(holders.holders.find((h) => h.fullName === 'Наследник 1')!.via).toEqual([{ ownerId: a.id, fullName: 'Притежател А' }]);

        // A cycle down the line is refused: k1 dies, and would leave it back to A.
        await updateLandOwner(A, k1.id, { deceasedAt: '2026-01-01' });
        await expect(setLandOwnerHeirs(A, k1.id, { heirs: [{ heirId: a.id, numerator: 1, denominator: 1 }] }))
            .rejects.toMatchObject({ code: 'LAND_HEIR_CYCLE' });

        // Removing a person takes their shares with them, so the parcel still adds up.
        await deleteLandOwner(A, b.id);
        expect((await getParcelOwners(A, parcelId)).total).toEqual({ numerator: 1, denominator: 2 });
    });

    it('another farm sees none of it — and the farm itself does', async () => {
        expect((await listLandOwners(A)).length).toBeGreaterThan(0);
        expect(await listLandOwners(B)).toEqual([]);
        const someone = (await listLandOwners(A))[0];
        await expect(updateLandOwner(B, someone.id, { fullName: 'Чужд' })).rejects.toMatchObject({ code: 'LAND_OWNER_NOT_FOUND' });
        await expect(getParcelOwners(B, parcelId)).rejects.toMatchObject({ code: 'LAND_SHARE_PARCEL_NOT_FOUND' });
        const theirs = await createLandOwner(B, { fullName: 'Друг' });
        await expect(setLandOwnerShares(B, theirs.id, { shares: [{ parcelId, numerator: 1, denominator: 2 }] }))
            .rejects.toMatchObject({ code: 'LAND_SHARE_PARCEL_NOT_FOUND' });
    });
});
