/**
 * «Полета по землища» (agrent-ios #807; owner 2026-12-21), against a real
 * database: fields grouped by землище for a harvest year — the year's
 * «История» record first, today's crop for the current year with none, no
 * crop for an older year with none — the sown area per year at today's
 * areas, a catch crop counted under its crop but its field once, and another
 * farm seeing none of it. Synthetic names and settlement codes only.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { getFieldsByDistrict } from '@/app-layer/usecases/fields-by-district';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `fbd-a-${TAG}`;
const TENANT_B = `fbd-b-${TAG}`;
/** 21 June 2026: the current harvest year is 2026. */
const NOW = new Date('2026-06-21T09:00:00Z');

describe('fields by district — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[fields-by-district] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(TENANT_A).not.toBe(TENANT_B);
    });
});

describeFn('fields by district — real database', () => {
    const A = makeRequestContext('READER', { tenantId: TENANT_A });
    const B = makeRequestContext('READER', { tenantId: TENANT_B });

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: `Блок ${TAG}` } });
        const field = (id: string, data: Record<string, unknown>) =>
            globalPrisma.parcel.create({ data: { id: `${id}-${TAG}`, tenantId: TENANT_A, locationId: loc.id, ...data } as never });
        await field('north', { name: '99871.1.1', areaHa: 10, cropType: 'Пшеница', landDistrict: 'Синтетично (99871)', locality: 'СИНТЕТИЧНА МЕСТНОСТ' });
        await field('south', { name: '99871.2.1', areaHa: 5, cropType: 'Царевица' });
        await field('east', { name: '99872.1.1', areaHa: 4, cropType: null, landDistrict: 'Друго (99872)' });
        await field('loose', { name: 'Нивата при реката', areaHa: 2, cropType: 'Ечемик' });
        const season = (parcel: string, year: number, cropType: string) =>
            globalPrisma.parcelCropSeason.create({ data: { tenantId: TENANT_A, parcelId: `${parcel}-${TAG}`, year, cropType } });
        await season('north', 2025, 'Слънчоглед');
        await season('north', 2026, 'Пшеница');
        await season('north', 2026, 'Фуражен грах'); // a catch crop
        await season('east', 2025, 'Рапица');
    });

    afterAll(async () => {
        await globalPrisma.parcelCropSeason.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('groups the fields by землище, named ones first, the fields naming none last', async () => {
        const out = await getFieldsByDistrict(A, { now: NOW });
        expect(out.year).toBe(2026);
        expect(out.districts.map((d) => [d.ekatte, d.name])).toEqual([
            ['99872', 'Друго (99872)'],
            ['99871', 'Синтетично (99871)'],
            [null, null],
        ]);
        const synth = out.districts[1];
        expect(synth.fields.map((f) => f.name)).toEqual(['99871.1.1', '99871.2.1']);
        expect(synth.areaHa).toBe(15);
        expect(synth.fields[0].locality).toBe('СИНТЕТИЧНА МЕСТНОСТ');
    });

    it('takes the year’s record, then today’s crop for the current year only', async () => {
        const now = await getFieldsByDistrict(A, { now: NOW });
        const byName = Object.fromEntries(now.districts.flatMap((d) => d.fields).map((f) => [f.name, f]));
        expect(byName['99871.1.1']).toMatchObject({ crops: ['Пшеница', 'Фуражен грах'], cropSource: 'season' });
        expect(byName['99871.2.1']).toMatchObject({ crops: ['Царевица'], cropSource: 'current' });
        expect(byName['99872.1.1']).toMatchObject({ crops: [], cropSource: null });

        const past = await getFieldsByDistrict(A, { year: 2025, now: NOW });
        const pastByName = Object.fromEntries(past.districts.flatMap((d) => d.fields).map((f) => [f.name, f]));
        expect(pastByName['99871.1.1'].crops).toEqual(['Слънчоглед']);
        expect(pastByName['99871.2.1']).toMatchObject({ crops: [], cropSource: null }, );
    });

    it('sums each year at today’s areas, a catch crop under its crop and its field once', async () => {
        const out = await getFieldsByDistrict(A, { now: NOW });
        expect(out.years).toEqual([2026, 2025]);
        expect(out.areaIsToday).toBe(true);
        const y2026 = out.areasByYear.find((y) => y.year === 2026)!;
        // north 10 + south 5 + loose 2; east has no crop.
        expect(y2026.areaHa).toBe(17);
        expect(y2026.crops).toEqual([
            { crop: 'Пшеница', areaHa: 10 },
            { crop: 'Фуражен грах', areaHa: 10 },
            { crop: 'Царевица', areaHa: 5 },
            { crop: 'Ечемик', areaHa: 2 },
        ]);
        const y2025 = out.areasByYear.find((y) => y.year === 2025)!;
        expect(y2025).toEqual({ year: 2025, areaHa: 14, crops: [{ crop: 'Слънчоглед', areaHa: 10 }, { crop: 'Рапица', areaHa: 4 }] });
    });

    it('shows another farm none of it', async () => {
        const out = await getFieldsByDistrict(B, { now: NOW });
        expect(out.districts).toEqual([]);
        expect(out.areasByYear).toEqual([{ year: 2026, areaHa: 0, crops: [] }]);
    });
});
