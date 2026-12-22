/**
 * The имоти inside a farm's field, and the partial-number search (#3424) —
 * against a real PostGIS, because the inside/outside decision IS the SQL.
 *
 * Owner, 2026-12-07: a farm's numbered parcel is often a whole масив
 * («20688.13» is all 118 имоти of масив 13, measured), so the map keeps the
 * field's name and lists the имоти inside. What has to hold:
 *   - an имот inside the field is listed, numbers in NUMERIC order;
 *   - a neighbour's имот that only grazes the edge is NOT (half of the имот
 *     must lie inside);
 *   - the settlement is read from the field's NAME when it stores neither an
 *     `ekatte` nor a cadastral number — which is how every numbered parcel in
 *     production is stored;
 *   - another tenant cannot read the field (raw SQL bypasses Prisma's tenant
 *     filter, so the `tenantId` equality is the whole guard);
 *   - and the partial search finds by STARTS-WITH, nothing else.
 * Every ЕКАТТЕ here exists only in this file.
 */
process.env.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';

import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import {
    listCadastreParcelsWithin,
    listFieldCadastreParcels,
    searchCadastreByPrefix,
} from '@/app-layer/usecases/cadastre-search';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `cfp-a-${TAG}`;
const TENANT_B = `cfp-b-${TAG}`;
const EK = '12398';

/** The farm's field: a square of side D. */
const LON = 25.5;
const LAT = 42.7;
const D = 0.002;

const RING = (lon: number, lat: number, d: number) =>
    `POLYGON((${lon} ${lat}, ${lon + d} ${lat}, ${lon + d} ${lat + d}, ${lon} ${lat + d}, ${lon} ${lat}))`;

/** A rectangle as a cadastre row, its box columns derived as the index job derives them. */
function imot(cadastralId: string, lon: number, lat: number, w: number, h: number) {
    return {
        cadastralId,
        ekatte: EK,
        geometry: {
            type: 'MultiPolygon' as const,
            coordinates: [[[[lon, lat], [lon + w, lat], [lon + w, lat + h], [lon, lat + h], [lon, lat]]]],
        },
        nusetype: '2100',
        minLon: lon,
        minLat: lat,
        maxLon: lon + w,
        maxLat: lat + h,
    };
}

describe('cadastre field parcels — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) {
            console.warn(
                '\n[cadastre-field-parcels] SKIPPED — no database reachable.\n' +
                    '  NOT verified: which имоти count as inside a field (the PostGIS\n' +
                    '  share test), that another tenant cannot read the field, and the\n' +
                    '  numeric order of a partial-number search.\n',
            );
        }
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') {
            expect(DB_AVAILABLE).toBe(true);
        }
        expect(true).toBe(true);
    });
});

describeFn('cadastre field parcels — real PostGIS', () => {
    const CTX_A = makeRequestContext('EDITOR', { tenantId: TENANT_A });
    const CTX_B = makeRequestContext('EDITOR', { tenantId: TENANT_B });
    let locationId = '';
    const parcelId = randomUUID();
    const unnumberedId = randomUUID();

    async function clearGlobal() {
        await globalPrisma.cadastreLookupParcel.deleteMany({ where: { ekatte: EK } });
        await globalPrisma.cadastreLookupSettlement.deleteMany({ where: { ekatte: EK } });
    }

    beforeAll(async () => {
        await clearGlobal();
        for (const id of [TENANT_A, TENANT_B]) {
            await globalPrisma.tenant.create({ data: { id, name: `Tenant ${id}`, slug: id } });
        }
        const loc = await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: `Loc ${TAG}` } });
        locationId = loc.id;
        // As production stores them: no `ekatte`, no `cadastralId`, the
        // settlement only in the name.
        for (const [id, name] of [
            [parcelId, `${EK}.13`],
            [unnumberedId, 'Нивата при реката'],
        ] as const) {
            await globalPrisma.$executeRawUnsafe(
                `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
                 VALUES ($1,$2,$3,$4,$5, ST_Multi(ST_SetSRID(ST_GeomFromText($6), 4326)), NOW(), NOW())`,
                id, TENANT_A, loc.id, name, 4, RING(LON, LAT, D),
            );
        }
        await globalPrisma.cadastreLookupSettlement.create({
            data: { ekatte: EK, archiveFetchedAt: new Date(), absent: false, parcelCount: 5, indexedAt: new Date() },
        });
        const half = D / 2;
        await globalPrisma.cadastreLookupParcel.createMany({
            data: [
                // Two имоти filling the field's west half, numbered so the
                // string order and the numeric order disagree.
                imot(`${EK}.13.10`, LON, LAT, half, half),
                imot(`${EK}.13.2`, LON, LAT + half, half, half),
                // Inside the east half: listed.
                imot(`${EK}.13.3`, LON + half, LAT, half, D),
                // A neighbour: a fifth of it lies inside the field's east edge.
                imot(`${EK}.14.1`, LON + D - D / 10, LAT, D / 2, D),
                // Far away, same settlement and масив.
                imot(`${EK}.13.4`, LON + 0.05, LAT + 0.05, D, D),
            ],
        });
    });

    afterAll(async () => {
        try {
            await clearGlobal();
            await globalPrisma.$executeRawUnsafe(`DELETE FROM "Parcel" WHERE "tenantId" IN ($1,$2)`, TENANT_A, TENANT_B);
            await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
            await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } });
        } finally {
            await globalPrisma.$disconnect();
        }
    });

    it('lists the имоти inside the field, in numeric order, and not the neighbour on its edge', async () => {
        const out = await listFieldCadastreParcels(CTX_A, locationId, parcelId);
        expect(out).toMatchObject({ configured: true, state: 'ok', ekatte: EK, truncated: false });
        // Positive control for the neighbour's absence: it IS in the table and
        // its box meets the field's, so only the share test can leave it out.
        expect(out?.features.map((f) => f.properties.upi)).toEqual([`${EK}.13.2`, `${EK}.13.3`, `${EK}.13.10`]);
        expect(out?.features[0].geometry.type).toMatch(/Polygon$/);
    });

    it('refuses another tenant the field', async () => {
        expect(await listFieldCadastreParcels(CTX_B, locationId, parcelId)).toBeNull();
    });

    it('says no settlement when the field names none', async () => {
        const out = await listFieldCadastreParcels(CTX_A, locationId, unnumberedId);
        expect(out).toMatchObject({ state: 'noSettlement', ekatte: null, features: [] });
    });

    it('finds by starts-with, in numeric order', async () => {
        const out = await searchCadastreByPrefix(CTX_A, `${EK}.13`);
        expect(out.state).toBe('ok');
        expect(out.features.map((f) => f.properties.upi)).toEqual([
            `${EK}.13.2`,
            `${EK}.13.3`,
            `${EK}.13.4`,
            `${EK}.13.10`,
        ]);
        expect((await searchCadastreByPrefix(CTX_A, `${EK}.14`)).features.map((f) => f.properties.upi)).toEqual([
            `${EK}.14.1`,
        ]);
        expect((await searchCadastreByPrefix(CTX_A, `${EK}.2`)).features).toEqual([]);
    });

    it('cuts a long answer after the first fifty in numeric order', async () => {
        await globalPrisma.cadastreLookupParcel.createMany({
            // Inserted backwards, and one stored as two rows.
            data: [...Array.from({ length: 60 }, (_, i) => 60 - i), 7].map((n) => imot(`${EK}.30.${n}`, LON + 0.2, LAT + 0.2, D, D)),
        });
        const out = await searchCadastreByPrefix(CTX_A, `${EK}.30`);
        expect(out.truncated).toBe(true);
        expect([...new Set(out.features.map((f) => f.properties.upi))]).toEqual(
            Array.from({ length: 50 }, (_, i) => `${EK}.30.${i + 1}`),
        );
        await globalPrisma.cadastreLookupParcel.deleteMany({ where: { cadastralId: { startsWith: `${EK}.30.` } } });
    });

    // #3459 — any ФБ on the orthophoto map, the farm's or a neighbour's.
    const fb = {
        type: 'Polygon' as const,
        coordinates: [[[LON, LAT], [LON + D, LAT], [LON + D, LAT + D], [LON, LAT + D], [LON, LAT]]],
    };

    it('lists the имоти inside a ФБ outline, by the settlement the index holds there', async () => {
        // The ФБ is numbered under ANOTHER settlement (as 24236-608 lies over
        // 15655's имоти, measured): the index is what finds EK.
        const out = await listCadastreParcelsWithin(CTX_B, fb, '99999');
        expect(out).toMatchObject({ state: 'ok', ekatte: '99999', truncated: false });
        expect('features' in out && out.features.map((f) => f.properties.upi)).toEqual([
            `${EK}.13.2`,
            `${EK}.13.3`,
            `${EK}.13.10`,
        ]);
    });

    it('refuses an outline larger than any ФБ', async () => {
        const huge = {
            type: 'Polygon' as const,
            coordinates: [[[LON, LAT], [LON + 0.2, LAT], [LON + 0.2, LAT + 0.2], [LON, LAT + 0.2], [LON, LAT]]],
        };
        expect(await listCadastreParcelsWithin(CTX_A, huge, null)).toEqual({ tooLarge: true });
    });

    it('says no settlement for an outline over nothing indexed and with no number', async () => {
        const away = {
            type: 'Polygon' as const,
            coordinates: [[[27.9, 43.2], [27.901, 43.2], [27.901, 43.201], [27.9, 43.201], [27.9, 43.2]]],
        };
        expect(await listCadastreParcelsWithin(CTX_A, away, null)).toMatchObject({ state: 'noSettlement', features: [] });
    });
});

