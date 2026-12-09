/**
 * The parcel «i» page's owners against the real database (#3474): legal
 * entities by name, private owners as a count, and the farm's OWN lessor —
 * never another farm's.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { cadastreParcelOwners, isCadastralParcelId } from '@/app-layer/usecases/cadastre-owners';

const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `cpo-a-${TAG}`;
const TENANT_B = `cpo-b-${TAG}`;
const EK = '98765';
const ID = `${EK}.13.2`;

describe('cadastre parcel owners — execution status', () => {
    it('reports whether the DB-backed assertions ran', () => {
        if (!DB_AVAILABLE) console.warn('[cadastre-parcel-owners] SKIPPED — no database reachable.');
        expect(isCadastralParcelId(ID)).toBe(true);
        expect(isCadastralParcelId('98765-13')).toBe(false);
        expect(isCadastralParcelId('98765.13')).toBe(false);
    });
});

describeFn('cadastre parcel owners — real database', () => {
    const CTX_A = makeRequestContext('EDITOR', { tenantId: TENANT_A });
    const CTX_B = makeRequestContext('EDITOR', { tenantId: TENANT_B });

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) {
            await db.tenant.create({ data: { id, name: `Tenant ${id}`, slug: id } });
        }
        await db.cadastreOwner.createMany({
            data: [
                { cadastralId: ID, ekatte: EK, eik: '000024663', name: 'Община Примерна', rightType: 'собственост', subjectKind: 'Община', sourceDate: new Date('2026-11-01') },
                { cadastralId: `${EK}.13.3`, ekatte: EK, eik: '203045511', name: 'Друга ЕООД', rightType: 'собственост', subjectKind: 'ЕООД' },
            ],
        });
        await db.cadastreParcelPrivateOwners.create({ data: { cadastralId: ID, ekatte: EK, count: 2 } });
        const loc = await db.location.create({ data: { tenantId: TENANT_A, name: `Loc ${TAG}` } });
        const parcel = await db.parcel.create({ data: { tenantId: TENANT_A, locationId: loc.id, name: `П ${TAG}`, cadastralId: ID } });
        await db.parcelLease.create({
            data: { tenantId: TENANT_A, parcelId: parcel.id, lessorName: 'Наемодател А', startDate: new Date('2025-10-01') },
        });
    });

    afterAll(async () => {
        await db.cadastreOwner.deleteMany({ where: { ekatte: EK } });
        await db.cadastreParcelPrivateOwners.deleteMany({ where: { ekatte: EK } });
        await db.$disconnect();
    });

    it('names the companies, counts the private owners, and shows the farm its own lessor', async () => {
        const out = await cadastreParcelOwners(CTX_A, ID);
        expect(out.companies.map((c) => c.name)).toEqual(['Община Примерна']);
        expect(out.privateOwners).toBe(2);
        expect(out.lease?.lessorName).toBe('Наемодател А');
        expect(out.sourceDate).toBe('2026-11-01T00:00:00.000Z');
    });

    it('another farm sees the same register, and NOT the first farm\'s lessor', async () => {
        const out = await cadastreParcelOwners(CTX_B, ID);
        expect(out.companies.map((c) => c.name)).toEqual(['Община Примерна']);
        expect(out.lease).toBeNull();
    });

    it('control: a parcel with nothing on record has no owners and no lease', async () => {
        const out = await cadastreParcelOwners(CTX_A, `${EK}.99.9`);
        expect(out.companies).toEqual([]);
        expect(out.privateOwners).toBe(0);
        expect(out.lease).toBeNull();
    });
});
