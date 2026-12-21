/**
 * Имоти by местност (#3666; owner 2026-12-21), against a real database: a
 * case-insensitive part of the name finds its местност and its parcels, in
 * numeric order, across the named settlements; another settlement's same name
 * is not read unless named; and nothing matches nothing. Synthetic
 * settlements and names only.
 */
process.env.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';

import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { searchCadastreByLocality } from '@/app-layer/usecases/cadastre-search';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(60_000);

/** Two synthetic settlement codes nothing else in the suite uses. */
const EK_A = '99871';
const EK_B = '99872';

function imot(cadastralId: string, ekatte: string, locality: string | null) {
    const lon = 25.5, lat = 42.7, d = 0.001;
    return {
        cadastralId,
        ekatte,
        locality,
        nusetype: '2100',
        geometry: { type: 'MultiPolygon' as const, coordinates: [[[[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]]] },
        minLon: lon, minLat: lat, maxLon: lon + d, maxLat: lat + d,
    };
}

describe('cadastre locality search — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[cadastre-locality-search] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(EK_A).not.toBe(EK_B);
    });
});

describeFn('cadastre locality search — real database', () => {
    const CTX = makeRequestContext('EDITOR', { tenantId: 'cls-tenant' });

    async function clear() {
        await globalPrisma.cadastreLookupParcel.deleteMany({ where: { ekatte: { in: [EK_A, EK_B] } } });
        await globalPrisma.cadastreLookupSettlement.deleteMany({ where: { ekatte: { in: [EK_A, EK_B] } } });
    }

    beforeAll(async () => {
        await clear();
        for (const ekatte of [EK_A, EK_B]) {
            await globalPrisma.cadastreLookupSettlement.create({
                data: { ekatte, archiveFetchedAt: new Date(), absent: false, parcelCount: 3, indexedAt: new Date() },
            });
        }
        await globalPrisma.cadastreLookupParcel.createMany({
            data: [
                imot(`${EK_A}.13.10`, EK_A, 'СИНТЕТИЧНОТО ПОЛЕ'),
                imot(`${EK_A}.13.2`, EK_A, 'СИНТЕТИЧНОТО ПОЛЕ'),
                imot(`${EK_A}.14.1`, EK_A, 'ДРУГА МЕСТНОСТ'),
                imot(`${EK_A}.15.1`, EK_A, null),
                imot(`${EK_B}.1.1`, EK_B, 'СИНТЕТИЧНОТО ПОЛЕ'),
            ],
        });
    });

    afterAll(async () => {
        try { await clear(); } finally { await globalPrisma.$disconnect(); }
    });

    it('finds a местност by part of its name, any case, with its parcels in numeric order', async () => {
        const out = await searchCadastreByLocality(CTX, 'синтетич', [EK_A]);
        expect(out.state).toBe('ok');
        expect(out.localities).toEqual(['СИНТЕТИЧНОТО ПОЛЕ']);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${EK_A}.13.2`, `${EK_A}.13.10`]);
        expect(out.features.every((f) => f.properties.locality === 'СИНТЕТИЧНОТО ПОЛЕ')).toBe(true);
    });

    it('reads only the settlements named, and all of them', async () => {
        const one = await searchCadastreByLocality(CTX, 'поле', [EK_A]);
        expect(one.features.some((f) => f.properties.upi.startsWith(EK_B))).toBe(false);
        const both = await searchCadastreByLocality(CTX, 'поле', [EK_A, EK_B]);
        expect(both.features.map((f) => f.properties.upi)).toContain(`${EK_B}.1.1`);
    });

    it('matches nothing for a name nobody has, and never a parcel with no местност', async () => {
        const none = await searchCadastreByLocality(CTX, 'несъществуваща', [EK_A]);
        expect(none).toMatchObject({ state: 'ok', features: [], localities: [] });
        const other = await searchCadastreByLocality(CTX, 'друга', [EK_A]);
        expect(other.features.map((f) => f.properties.upi)).toEqual([`${EK_A}.14.1`]);
    });
});
