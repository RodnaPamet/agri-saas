/**
 * What «Заявление по чл. 70» reads from the «Аренда» register (#3636), against
 * a real database: which contracts are in the farming year, what is named as
 * missing, that no ЕГН comes out of the farm's own details, that the choices
 * have to match the register, and that another farm sees none of it. The
 * routes are run with the flag off and on. Synthetic names and numbers only.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

const getTenantCtxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: (...a: unknown[]) => getTenantCtxMock(...a),
}));
let flagOn = false;
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: async (key: string) => {
        if (key !== 'arenda.art70' || !flagOn) throw jest.requireActual('@/lib/errors/types').notFound('Not found');
    },
}));

// What КАИС's file is asked for, without asking for it.
const resolveMock = jest.fn(async (_ctx: unknown, ekattes: string[]) => ({ pending: new Set(ekattes) }));
jest.mock('@/app-layer/usecases/cadastre-settlement-index', () => ({
    resolveSettlementIndexes: (ctx: unknown, ekattes: string[]) => resolveMock(ctx, ekattes),
}));

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { NextRequest } from 'next/server';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { prismaTestClient } from '../helpers/db';
import { hashForLookup } from '@/lib/security/encryption';
import { createLandProperty, deleteLandProperty, setLeaseProperties } from '@/app-layer/usecases/land-properties';
import { getArt70Data, getArt70Document, recordArt70Filing, removeArt70Filing } from '@/app-layer/usecases/art70';
import { farmToday } from '@/lib/calendar-day-key';
import { GET } from '@/app/api/t/[tenantSlug]/arenda/art70/route';
import { POST } from '@/app/api/t/[tenantSlug]/arenda/art70/pdf/route';
import { POST as FILE } from '@/app/api/t/[tenantSlug]/arenda/art70/filings/route';
import { DELETE } from '@/app/api/t/[tenantSlug]/arenda/art70/filings/[filingId]/route';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `a70-a-${TAG}`;
const TENANT_B = `a70-b-${TAG}`;
const YEAR = 2027;
// Made-up, with a valid checksum.
const EGN = '7501010010';
const EIK = '111111113';

describe('art70 — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[art70] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(TENANT_A).not.toBe(TENANT_B);
    });
});

describeFn('art70 — real database', () => {
    const USER_ID = `a70-user-${TAG}`;
    const A = makeRequestContext('ADMIN', { tenantId: TENANT_A, tenantSlug: TENANT_A, userId: USER_ID });
    const B = makeRequestContext('ADMIN', { tenantId: TENANT_B, tenantSlug: TENANT_B, userId: USER_ID });
    const ids: Record<string, string> = {};
    let parcelId = '';
    const lease = async (lessorName: string, data: Record<string, unknown>, propertyIds: string[]) => {
        const { id } = await globalPrisma.parcelLease.create({ data: { tenantId: TENANT_A, parcelId, lessorName, ...data } as never });
        if (propertyIds.length > 0) await setLeaseProperties(A, id, { propertyIds });
        return id;
    };
    const d = (day: string) => new Date(`${day}T00:00:00Z`);
    const profile = async (data: Record<string, unknown>) => {
        await prismaTestClient().farmProfile.upsert({ where: { tenantId: TENANT_A }, create: { tenantId: TENANT_A, ...data }, update: data });
    };

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const email = `${USER_ID}@example.test`;
        await globalPrisma.user.create({ data: { id: USER_ID, email, emailHash: hashForLookup(email) } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } });
        parcelId = (await globalPrisma.parcel.create({ data: { tenantId: TENANT_A, locationId: loc.id, name: 'SYNTH-70', areaHa: 5 } })).id;
        for (const [key, cadastralId, areaDca] of [
            ['p2', '99871-1-2', 20], ['p10', '99871-1-10', 10], ['bare', '99871-1-3', null], ['other', '99872-4-4', 7], ['lapsed', '99871-1-20', 3], ['none', '99871-1-4', 3],
        ] as const) ids[key] = (await createLandProperty(A, { cadastralId, areaDca })).id;

        await lease('Синт Пълен', { documentRef: 'Договор №12/2024', startDate: d('2024-10-01'), endDate: d('2034-09-30'), officeRegistered: true, entryNumber: '55', entryDate: d('2024-10-08') }, [ids.p2, ids.p10]);
        await lease('Синт Празен', { kind: 'NAEM', documentRef: `ЕГН ${EGN}` }, [ids.bare]);
        await lease('Синт Друго землище', { documentRef: '5', startDate: d('2027-10-01'), endDate: d('2028-10-01') }, [ids.other]);
        // On the edges: over as the year begins, and starting as it ends.
        await lease('Синт Изтекъл', { startDate: d('2020-10-01'), endDate: d('2027-10-01') }, [ids.p2]);
        await lease('Синт Изтекъл', { startDate: d('2020-10-01'), endDate: d('2027-09-30') }, [ids.lapsed]);
        // The same contract, entered on the second field the имот lies in.
        await lease('Синт Пълен', { documentRef: '№ 12/2024', startDate: d('2024-10-01'), endDate: d('2034-09-30') }, [ids.p10]);
        await lease('Синт Бъдещ', { startDate: d('2028-10-01'), endDate: d('2038-09-30') }, [ids.p2]);
        await lease('Синт Несвързан', { startDate: d('2024-10-01'), endDate: d('2034-09-30') }, []);
        // КАИС has two of the three имоти of the first землище, and nothing of the second.
        await globalPrisma.cadastreLookupParcel.createMany({
            data: [['99871.1.2', '2500'], ['99871.1.10', '2800'], ['99871.1.3', '2230']].map(([cadastralId, nusetype]) => ({ cadastralId, nusetype, ekatte: '99871' })),
        });
        await globalPrisma.cadastreSettlementFolder.upsert({
            where: { ekatte: '99871' },
            create: { ekatte: '99871', name: 'с. Синтово', path: `/${TAG}`, communePath: `/${TAG}` },
            update: { name: 'с. Синтово' },
        });
    });

    afterAll(async () => {
        const where = { tenantId: { in: [TENANT_A, TENANT_B] } };
        await globalPrisma.cadastreLookupParcel.deleteMany({ where: { ekatte: '99871' } });
        await globalPrisma.cadastreSettlementFolder.deleteMany({ where: { ekatte: '99871' } });
        await globalPrisma.art70Filing.deleteMany({ where });
        await globalPrisma.farmProfile.deleteMany({ where });
        await globalPrisma.leaseProperty.deleteMany({ where });
        await globalPrisma.landProperty.deleteMany({ where });
        await globalPrisma.parcelLease.deleteMany({ where });
        await globalPrisma.parcel.deleteMany({ where });
        await globalPrisma.location.deleteMany({ where });
        await globalPrisma.auditLog.deleteMany({ where }).catch(() => undefined);
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.user.deleteMany({ where: { id: USER_ID } }).catch(() => undefined);
        await globalPrisma.$disconnect();
        await prismaTestClient().$disconnect();
    });

    it('lists the year\'s имоти by землище, in the order of their numbers', async () => {
        const data = await getArt70Data(A, YEAR);
        expect(data.settlements.map((s) => [s.ekatte, s.name, s.properties.map((p) => p.cadastralId)])).toEqual([
            ['99871', 'с. Синтово', ['99871.1.2', '99871.1.3', '99871.1.10']],
            ['99872', null, ['99872.4.4']],
        ]);
        // The contract that ended on 1 October and the one that begins a year later are not in it.
        expect(data.settlements[0].properties[0]).toMatchObject({
            areaDca: 20,
            gaps: [],
            contracts: [{ lessorName: 'Синт Пълен', kind: 'ARENDA', number: '12/2024', startsOn: '2024-10-01', endsOn: '2034-09-30' }],
        });
        expect(data.settlements[0].properties[0].contracts).toHaveLength(1);
        // Control: the expired one is there for the year it did cover.
        const before = await getArt70Data(A, YEAR - 1);
        expect(before.settlements[0].properties[0].contracts.map((c) => c.lessorName)).toEqual(['Синт Изтекъл', 'Синт Пълен']);
    });

    it('names every gap, and a contract with no имот', async () => {
        const data = await getArt70Data(A, YEAR);
        expect(data.settlements[0].properties[1].gaps.map((g) => g.reason)).toEqual(['NO_AREA', 'NO_LAND_USE', 'NOT_REGISTERED', 'NO_CONTRACT_NUMBER', 'NO_ENTRY', 'NO_START', 'NO_END']);
        expect(data.contractsWithoutProperties).toEqual([expect.objectContaining({ lessorName: 'Синт Несвързан', parcelName: 'SYNTH-70' })]);
        expect(data.truncated).toBe(false);
    });

    it('reads the land use from КАИС, leaves what is not farmland empty, and asks only for the землище it has nothing of', async () => {
        resolveMock.mockClear();
        const data = await getArt70Data(A, YEAR);
        expect(data.settlements.map((s) => [s.landUsePending, s.properties.map((p) => p.landUse)])).toEqual([
            [false, ['Нива', null, 'Пасище']],
            [true, [null]],
        ]);
        expect(resolveMock.mock.calls.map((c) => c[1])).toEqual([['99872']]);
    });

    it('prints no ЕГН typed in as the entry number', async () => {
        const { id } = (await globalPrisma.parcelLease.findFirst({ where: { tenantId: TENANT_A, documentRef: '5' } }))!;
        await globalPrisma.parcelLease.update({ where: { id }, data: { entryNumber: `ЕГН ${EGN}` } });
        const contract = (await getArt70Data(A, YEAR)).settlements[1].properties[0].contracts[0];
        await globalPrisma.parcelLease.update({ where: { id }, data: { entryNumber: null } });
        expect(contract).toMatchObject({ number: '5', entryNumber: null });
    });

    it('names the имоти left without a contract that year, and only then', async () => {
        expect((await getArt70Data(A, YEAR)).propertiesWithoutContract).toEqual(['99871.1.4', '99871.1.20']);
        // Control: the year before, the contract that ran out still covers one of them.
        expect((await getArt70Data(A, YEAR - 1)).propertiesWithoutContract).toEqual(['99871.1.4', '99872.4.4']);
    });

    it('lists a contract entered on two fields once', async () => {
        const p10 = (await getArt70Data(A, YEAR)).settlements[0].properties[2];
        expect(p10.contracts).toHaveLength(1);
        // Marked on one of the two, and a pasture.
        expect(p10.gaps.map((g) => g.reason)).toEqual(['PASTURE']);
    });

    it('takes the applicant from the farm\'s details, and no ЕГН with it', async () => {
        await profile({ producerName: 'Синт Стопанство ЕООД', eik: EIK, address: 'ул. Синтетична 1', settlement: 'с. Синтово', municipality: 'Синт', oblast: 'Синтска' });
        expect((await getArt70Data(A, YEAR)).applicant).toEqual({
            name: 'Синт Стопанство ЕООД', eik: EIK, street: 'ул. Синтетична 1', settlement: 'с. Синтово',
            municipality: 'Синт', oblast: 'Синтска', egnWithheld: false,
        });
        await profile({ producerName: `Синт Земеделец, ЕГН ${EGN}`, eik: EGN });
        const data = await getArt70Data(A, YEAR);
        expect(data.applicant).toMatchObject({ name: null, eik: null, egnWithheld: true, street: 'ул. Синтетична 1' });
        expect(JSON.stringify(data)).not.toContain(EGN);
    });

    it('shows another farm nothing', async () => {
        expect(await getArt70Data(B, YEAR)).toMatchObject({ settlements: [], contractsWithoutProperties: [], propertiesWithoutContract: [], applicant: { name: null, eik: null } });
    });

    const choose = (choice: 'WISH' | 'NOT_WISH' | 'LEAVE_OUT', ...keys: string[]) => keys.map((k) => ({ propertyId: ids[k], choice }));
    const input = (choices: ReturnType<typeof choose>) => ({ farmingYear: YEAR, ekatte: '99871', choices });

    it('sorts one землище by the farmer\'s choices', async () => {
        const doc = await getArt70Document(A, input([...choose('WISH', 'p2'), ...choose('NOT_WISH', 'p10'), ...choose('LEAVE_OUT', 'bare')]));
        expect([doc.wish, doc.notWish].map((l) => l.map((p) => p.cadastralId))).toEqual([['99871.1.2'], ['99871.1.10']]);
    });

    it('refuses choices that are not exactly what the register holds', async () => {
        const changed = { code: 'ART70_REGISTER_CHANGED' };
        await expect(getArt70Document(A, input(choose('WISH', 'p2', 'p10')))).rejects.toMatchObject(changed);
        await expect(getArt70Document(A, input(choose('WISH', 'p2', 'p10', 'other')))).rejects.toMatchObject(changed);
        // One too many: taken off the register since, so it would go unsaid.
        await expect(getArt70Document(A, input(choose('WISH', 'p2', 'p10', 'bare', 'other')))).rejects.toMatchObject(changed);
        await expect(getArt70Document(B, input(choose('WISH', 'p2', 'p10', 'bare')))).rejects.toMatchObject(changed);
        await expect(getArt70Document(A, input(choose('LEAVE_OUT', 'p2', 'p10', 'bare')))).rejects.toMatchObject({ code: 'ART70_NOTHING_CHOSEN' });
    });

    it('is not there while the flag is off, and is a PDF when it is on', async () => {
        getTenantCtxMock.mockResolvedValue(A);
        const params = { params: Promise.resolve({ tenantSlug: TENANT_A }) };
        const read = () => GET(new NextRequest(`http://localhost/x?year=${YEAR}`), params);
        const write = () => POST(new NextRequest('http://localhost/x', {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input(choose('WISH', 'p2', 'p10', 'bare'))),
        }), params);
        flagOn = false;
        expect([(await read()).status, (await write()).status]).toEqual([404, 404]);
        flagOn = true;
        const page = await read();
        expect([page.status, page.headers.get('cache-control')]).toEqual([200, 'private, no-store']);
        const pdf = await write();
        expect(pdf.status).toBe(200);
        expect(pdf.headers.get('content-type')).toBe('application/pdf');
        expect(pdf.headers.get('cache-control')).toBe('private, no-store');
        expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString()).toBe('%PDF');
    });

    describe('«Подадох го» (#4098)', () => {
        const filing = (filedOn = farmToday(), ekatte = '99871', choices = [...choose('WISH', 'p2'), ...choose('NOT_WISH', 'p10'), ...choose('LEAVE_OUT', 'bare')]) =>
            ({ farmingYear: YEAR, ekatte, choices, filedOn });
        const first = async () => (await getArt70Data(A, YEAR)).settlements[0].filed;

        it('keeps what was handed in, and tells what changed since', async () => {
            expect(await first()).toBeNull();
            const { filingId } = await recordArt70Filing(A, filing());
            expect(await first()).toEqual({
                filingId, filedOn: farmToday(), changes: [],
                choices: [{ propertyId: ids.p2, choice: 'WISH' }, { propertyId: ids.bare, choice: 'LEAVE_OUT' }, { propertyId: ids.p10, choice: 'NOT_WISH' }],
            });
            // No lessor and no ЕГН is kept with it.
            const kept = JSON.stringify(await globalPrisma.art70Filing.findUniqueOrThrow({ where: { id: filingId } }));
            expect(kept).toContain('99871.1.2');
            expect(kept).not.toContain('Синт');
            expect(kept).not.toContain(EGN);

            await globalPrisma.landProperty.update({ where: { id: ids.p2 }, data: { areaDca: 18 } });
            await globalPrisma.landProperty.update({ where: { id: ids.bare }, data: { areaDca: 4 } });
            expect((await first())!.changes).toEqual([{ cadastralId: '99871.1.2', kind: 'AREA', was: '20', now: '18' }]);
            // Another year's application is not touched by it.
            expect((await getArt70Data(A, YEAR - 1)).settlements[0].filed).toBeNull();
        });

        it('lets a second one take its place, and gives the first back when it is taken back', async () => {
            const before = (await first())!;
            const { filingId } = await recordArt70Filing(A, filing());
            expect(await first()).toMatchObject({ filingId, changes: [] });
            await expect(removeArt70Filing(B, filingId)).rejects.toMatchObject({ code: 'ART70_FILING_NOT_FOUND' });
            await removeArt70Filing(A, filingId);
            expect(await first()).toEqual(before);
            await expect(removeArt70Filing(A, filingId)).rejects.toMatchObject({ code: 'ART70_FILING_NOT_FOUND' });
            expect(await globalPrisma.auditLog.count({ where: { tenantId: TENANT_A, entity: 'Art70Filing' } })).toBeGreaterThanOrEqual(3);
        });

        it('keeps a землище on the page when nothing of it is left', async () => {
            const { filingId } = await recordArt70Filing(A, filing(farmToday(), '99872', choose('WISH', 'other')));
            const leases = await globalPrisma.leaseProperty.findMany({ where: { tenantId: TENANT_A, propertyId: ids.other } });
            await globalPrisma.leaseProperty.deleteMany({ where: { propertyId: ids.other } });
            expect((await getArt70Data(A, YEAR)).settlements[1]).toMatchObject({
                ekatte: '99872', properties: [], landUsePending: false,
                filed: { filingId, changes: [{ cadastralId: '99872.4.4', kind: 'REMOVED' }] },
            });
            await globalPrisma.leaseProperty.createMany({ data: leases });
            await removeArt70Filing(A, filingId);
        });

        it('refuses a day that cannot be, choices the register does not hold, and somebody who may not write', async () => {
            const day = { code: 'ART70_FILED_ON_INVALID' };
            await expect(recordArt70Filing(A, filing('2099-01-01'))).rejects.toMatchObject(day);
            await expect(recordArt70Filing(A, filing(`${YEAR - 1}-09-30`))).rejects.toMatchObject(day);
            await expect(recordArt70Filing(A, filing(farmToday(), '99871', choose('WISH', 'p2')))).rejects.toMatchObject({ code: 'ART70_REGISTER_CHANGED' });
            const reader = makeRequestContext('READER', { tenantId: TENANT_A, tenantSlug: TENANT_A, userId: USER_ID });
            const kept = (await first())!.filingId;
            await expect(recordArt70Filing(reader, filing())).rejects.toMatchObject({ status: 403 });
            await expect(removeArt70Filing(reader, kept)).rejects.toMatchObject({ status: 403 });
            expect((await first())!.filingId).toBe(kept);
        });

        it('has both routes dark while the flag is off', async () => {
            getTenantCtxMock.mockResolvedValue(A);
            const write = () => FILE(new NextRequest('http://localhost/x', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(filing()),
            }), { params: Promise.resolve({ tenantSlug: TENANT_A }) });
            const remove = (filingId: string) => DELETE(new NextRequest('http://localhost/x', { method: 'DELETE' }), { params: Promise.resolve({ tenantSlug: TENANT_A, filingId }) });
            const kept = (await first())!.filingId;
            flagOn = false;
            expect([(await write()).status, (await remove(kept)).status]).toEqual([404, 404]);
            flagOn = true;
            const made = await write();
            expect(made.status).toBe(201);
            expect((await remove((await made.json()).filingId)).status).toBe(200);
            expect((await first())!.filingId).toBe(kept);
        });
    });

    it('forgets an имот taken off the register', async () => {
        await deleteLandProperty(A, ids.other);
        const data = await getArt70Data(A, YEAR);
        expect(data.settlements.map((s) => s.ekatte)).toEqual(['99871']);
        expect(data.contractsWithoutProperties.map((c) => c.lessorName)).toContain('Синт Друго землище');
    });
});
