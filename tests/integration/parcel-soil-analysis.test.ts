/**
 * «Почвен анализ» (#4012), through the usecases and the database: what a report
 * says comes back as it was given, and what cannot be one is refused.
 */
import { MembershipStatus, PrismaClient, Role } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { DB_AVAILABLE, DB_URL } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { CreateSoilAnalysisSchema } from '@/app-layer/schemas/parcel-history.schemas';
import { soilAnalysesFor } from '@/app-layer/ai/assistant/soil';
import { getParcelHistory } from '@/app-layer/usecases/parcel-history';
import { createSoilAnalysis, deleteSoilAnalysis, updateSoilAnalysis } from '@/app-layer/usecases/parcel-soil-analysis';
import { hashForLookup } from '@/lib/security/encryption';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `soil-${randomUUID().slice(0, 8)}`;

const farm = { tenantId: '', userId: '', parcelId: '', otherParcelId: '' };
const ctx = (role: 'OWNER' | 'READER' = 'OWNER') =>
    makeRequestContext(role, { userId: farm.userId, tenantId: farm.tenantId, tenantSlug: TAG });

/** An invented report. */
const REPORT = {
    sampledOn: '2026-09-14', laboratory: 'Тестова лаборатория', depthFromCm: 0, depthToCm: 30,
    phKcl: 5.6, humusPct: 2.35, mineralNitrogen: 24.8,
    phosphorus: 8.4, phosphorusUnit: 'P2O5_MG_100G', potassium: 27, potassiumUnit: 'K2O_MG_100G', notes: 'Проба от горния край',
} as const;
const add = (over: Record<string, unknown> = {}, key?: string) =>
    createSoilAnalysis(ctx(), farm.parcelId, CreateSoilAnalysisSchema.parse({ ...REPORT, ...over }), key);
const listed = async (options = {}) => getParcelHistory(ctx(), farm.parcelId, options);

beforeAll(async () => {
    if (!DB_AVAILABLE) return;
    const email = `${TAG}@example.test`;
    farm.userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
    farm.tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    await prisma.tenantMembership.create({
        data: { tenantId: farm.tenantId, userId: farm.userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
    });
    const { id: locationId } = await prisma.location.create({ data: { tenantId: farm.tenantId, name: 'Block' } });
    const parcel = async (name: string) =>
        (await prisma.parcel.create({ data: { tenantId: farm.tenantId, locationId, name, areaHa: 1 } })).id;
    farm.parcelId = await parcel('A');
    farm.otherParcelId = await parcel('B');
});
beforeEach(async () => {
    if (DB_AVAILABLE) await prisma.parcelSoilAnalysis.deleteMany({ where: { tenantId: farm.tenantId } });
});
afterAll(() => prisma.$disconnect());

describeFn('a laboratory\'s soil report on a parcel', () => {
    it('comes back as the report gives it, the newest sample first, with nothing invented', async () => {
        await add({ sampledOn: '2023-10-02', phosphorus: null, phosphorusUnit: null });
        const saved = await add();
        expect(saved).toMatchObject({ ...REPORT, phWater: null, totalNitrogenPct: null });

        const { soilAnalyses, soilAnalysesCursor } = await listed();
        expect(soilAnalyses.map((a) => a.sampledOn)).toEqual(['2026-09-14', '2023-10-02']);
        expect(soilAnalyses[0]).toEqual(saved);
        expect(soilAnalysesCursor).toBeNull();
        expect((await getParcelHistory(ctx(), farm.otherParcelId)).soilAnalyses).toEqual([]);
        // The words a person wrote are not readable in the database.
        const row = await prisma.parcelSoilAnalysis.findUniqueOrThrow({ where: { id: saved.id } });
        expect(row.notes).not.toContain('Проба');
    });

    it('is paged by the day of the sample, two of one day included', async () => {
        for (const sampledOn of ['2026-09-14', '2026-09-14', '2024-03-01']) await add({ sampledOn });
        const first = await listed({ limit: 1 });
        const second = await listed({ limit: 1, soilBefore: first.soilAnalysesCursor });
        const third = await listed({ limit: 1, soilBefore: second.soilAnalysesCursor });
        const all = [first, second, third].flatMap((page) => page.soilAnalyses);
        expect(all.map((a) => a.sampledOn)).toEqual(['2026-09-14', '2026-09-14', '2024-03-01']);
        expect(new Set(all.map((a) => a.id)).size).toBe(3);
        expect(third.soilAnalysesCursor).toBeNull();
    });

    it.each([
        ['no value at all', { phKcl: null, humusPct: null, mineralNitrogen: null, phosphorus: null, potassium: null }, 'SOIL_ANALYSIS_EMPTY'],
        ['phosphorus without its unit', { phosphorusUnit: null }, 'SOIL_UNIT_REQUIRED'],
        ['a pH that is none', { phKcl: 56 }, 'SOIL_VALUE_OUT_OF_RANGE'],
        ['one end of a depth', { depthToCm: null }, 'SOIL_DEPTH_INVALID'],
        ['a depth upside down', { depthFromCm: 30, depthToCm: 0 }, 'SOIL_DEPTH_INVALID'],
        ['a day that has not come', { sampledOn: '2999-01-01' }, 'SOIL_DAY_IN_FUTURE'],
    ])('refuses %s', async (_what, over, code) => {
        await expect(add(over)).rejects.toMatchObject({ code });
        expect((await listed()).soilAnalyses).toEqual([]);
    });

    it('a unit without its number is dropped, not kept as a trace of one', async () => {
        expect(await add({ potassium: null })).toMatchObject({ potassium: null, potassiumUnit: null });
    });

    it('a correction keeps what it does not name, and cannot take a unit from its number', async () => {
        const { id } = await add();
        const fixed = await updateSoilAnalysis(ctx(), farm.parcelId, id, { phKcl: 6.1, laboratory: null });
        expect(fixed).toMatchObject({ ...REPORT, phKcl: 6.1, laboratory: null });
        await expect(updateSoilAnalysis(ctx(), farm.parcelId, id, { phosphorusUnit: null })).rejects.toMatchObject({ code: 'SOIL_UNIT_REQUIRED' });
        await expect(updateSoilAnalysis(ctx(), farm.parcelId, id, { phKcl: 6.1 })).rejects.toMatchObject({ code: 'NO_FIELDS_TO_UPDATE' });
        const [entry] = await prisma.auditLog.findMany({ where: { tenantId: farm.tenantId, entityId: id, action: 'UPDATE' } });
        expect(JSON.stringify(entry.detailsJson)).toContain('phKcl');
        expect(JSON.stringify(entry.detailsJson)).not.toContain('Проба');
    });

    it('sent twice under one key it is one, and a removed one is gone from every read', async () => {
        const key = randomUUID();
        const [one, again] = [await add({}, key), await add({}, key)];
        expect(again.id).toBe(one.id);
        expect((await listed()).soilAnalyses).toHaveLength(1);

        await deleteSoilAnalysis(ctx(), farm.parcelId, one.id);
        expect((await listed()).soilAnalyses).toEqual([]);
        await expect(deleteSoilAnalysis(ctx(), farm.parcelId, one.id)).rejects.toMatchObject({ code: 'SOIL_ANALYSIS_NOT_FOUND' });
        await expect(updateSoilAnalysis(ctx(), farm.parcelId, one.id, { phKcl: 6 })).rejects.toMatchObject({ code: 'SOIL_ANALYSIS_NOT_FOUND' });
    });

    it('is written by those who may write, and only on its own parcel', async () => {
        await expect(createSoilAnalysis(ctx('READER'), farm.parcelId, CreateSoilAnalysisSchema.parse(REPORT))).rejects.toMatchObject({ status: 403 });
        const { id } = await add();
        await expect(deleteSoilAnalysis(ctx(), farm.otherParcelId, id)).rejects.toMatchObject({ code: 'SOIL_ANALYSIS_NOT_FOUND' });
        await expect(createSoilAnalysis(ctx(), 'no-such-parcel', CreateSoilAnalysisSchema.parse(REPORT))).rejects.toMatchObject({ code: 'PARCEL_NOT_FOUND' });
        expect((await getParcelHistory(ctx('READER'), farm.parcelId)).soilAnalyses).toHaveLength(1);
    });
});

describeFn('what the assistant reads of them', () => {
    it('the newest of every parcel, or all of one, each figure with its unit', async () => {
        await add({ sampledOn: '2023-10-02', phKcl: 5.1 });
        await add();
        await createSoilAnalysis(ctx(), farm.otherParcelId, CreateSoilAnalysisSchema.parse({ sampledOn: '2025-04-01', phWater: 6.4 }));

        const farmWide = await soilAnalysesFor(ctx());
        expect(farmWide.rows.map((r) => r.sampledOn).sort()).toEqual(['2025-04-01', '2026-09-14']);
        expect(farmWide.hasMore).toBe(false);
        const ofA = await soilAnalysesFor(ctx(), 'A');
        expect(ofA.rows.map((r) => r.sampledOn)).toEqual(['2026-09-14', '2023-10-02']);
        expect(ofA.rows[0]).toMatchObject({ parcel: 'Block · A', depthCm: '0–30' });
        expect(ofA.rows[0]!.measured).toContainEqual({ what: 'фосфор', value: 8.4, unit: 'P₂O₅, mg/100 g' });
        // A note is a person's words, and is not for the model.
        expect(JSON.stringify(ofA)).not.toContain('Проба');
        expect(await soilAnalysesFor(ctx(), 'Няма такава нива')).toMatchObject({ rows: [], unresolved: [{ said: 'Няма такава нива' }] });
    });
});
