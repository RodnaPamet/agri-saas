/**
 * Cadastre lookup by identifier (#3307) — the index build and the lookup,
 * against a REAL PostGIS.
 *
 * The unit tests mock `$queryRaw`, so they prove the job's decisions and not
 * the transform. This runs the import's own reprojection on a SYNTHETIC
 * КС2005 archive (WGS84 squares in central Bulgaria pushed into EPSG:7801 by
 * PostGIS, the way the import test builds its fixture), writes the real
 * `CadastreLookupParcel` / `CadastreLookupSettlement` tables, and reads them
 * back through the usecase:
 *   • the outline comes back in WGS84, where the square started;
 *   • `nusetype` is the archive's `usecode`;
 *   • an id the archive lacks is `notFound`, answered from the index;
 *   • a rebuild REPLACES the settlement's rows rather than adding to them.
 *
 * The archive is staged in storage with a fresh `CadastreArchive` row, so the
 * job's resolve reads the cache and never constructs a request. The ЕКАТТЕ is
 * one that exists only in this file, and its rows in the three GLOBAL tables
 * are cleared before and after — `resetDatabase` never touches global tables.
 */
process.env.STORAGE_PROVIDER = 'local';
process.env.CADASTRE_OPENDATA_INDEX_URL = 'https://kais.example.test';

import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import type { PrismaClient } from '@prisma/client';
import { getStorageProvider } from '@/lib/storage';
import { runCadastreLookupIndex } from '@/app-layer/jobs/cadastre-lookup-index';
import { lookupCadastreParcels } from '@/app-layer/usecases/cadastre-lookup';
import { parseLookupIds } from '@/lib/geo/cadastre-parcel-lookup';
import { buildCadastreShapefileZip, PRJ_WKT_7801 } from '../helpers/shapefile-fixture';
import { makeRequestContext } from '../helpers/make-context';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(60_000);

// A settlement code that exists only in this file.
const EK = '12399';

describeFn('cadastre lookup index — real PostGIS', () => {
    let testPrisma: PrismaClient;
    const squares: Array<Array<[number, number]>> = [];

    async function clear() {
        await testPrisma.cadastreLookupParcel.deleteMany({ where: { ekatte: EK } });
        await testPrisma.cadastreLookupSettlement.deleteMany({ where: { ekatte: EK } });
        await testPrisma.cadastreArchive.deleteMany({ where: { ekatte: EK } });
    }

    async function toSridRing(ring: Array<[number, number]>, srid: number): Promise<Array<[number, number]>> {
        const out: Array<[number, number]> = [];
        for (const [lon, lat] of ring) {
            const rows = await testPrisma.$queryRawUnsafe<Array<{ x: number; y: number }>>(
                `SELECT ST_X(g) AS x, ST_Y(g) AS y FROM (SELECT ST_Transform(ST_SetSRID(ST_MakePoint(${lon}, ${lat}), 4326), ${srid}) AS g) s`,
            );
            out.push([Number(rows[0].x), Number(rows[0].y)]);
        }
        return out;
    }

    beforeAll(async () => {
        if (!DB_AVAILABLE) return;
        testPrisma = prismaTestClient();
        await testPrisma.$connect();
        // Self-healing setup: a crashed earlier run may have left rows behind.
        await clear();

        const sq = (dx: number): Array<[number, number]> => {
            const lon = 25.5 + dx, lat = 42.7;
            return [[lon, lat], [lon + 0.002, lat], [lon + 0.002, lat + 0.0018], [lon, lat + 0.0018], [lon, lat]];
        };
        squares.push(sq(0), sq(0.01));
        const zip = await buildCadastreShapefileZip({
            features: [
                { ring: await toSridRing(squares[0], 7801), cadnum: `${EK}.10.1`, extra: { usecode: '2500' } },
                { ring: await toSridRing(squares[1], 7801), cadnum: `${EK}.10.2`, extra: { usecode: '2830' } },
            ],
            prjWkt: PRJ_WKT_7801,
            extraFields: [{ name: 'usecode', length: 6 }],
        });

        const storage = getStorageProvider();
        const storageKey = `cadastre-opendata/${EK}/lookup-test-${Date.now()}.zip`;
        const written = await storage.write(storageKey, zip, { mimeType: 'application/zip' });
        await testPrisma.cadastreArchive.create({
            data: {
                ekatte: EK,
                sourceDate: new Date(),
                storageKey,
                sizeBytes: written.sizeBytes,
                sourcePath: 'test/поземлени имоти.zip',
                fetchedAt: new Date(),
            },
        });
    });

    afterAll(async () => {
        if (!DB_AVAILABLE) return;
        try {
            await clear();
        } catch {
            /* best effort */
        }
        await testPrisma.$disconnect();
    });

    function ids(...values: string[]) {
        return parseLookupIds(values).valid;
    }

    test('indexes the settlement in WGS84 and answers from the index', async () => {
        const result = await runCadastreLookupIndex({ ekatte: EK });
        expect(result).toMatchObject({ ekatte: EK, outcome: 'indexed', parcels: 2, unusable: 0, archiveCached: true });

        const marker = await testPrisma.cadastreLookupSettlement.findUnique({ where: { ekatte: EK } });
        expect(marker).toMatchObject({ absent: false, parcelCount: 2 });
        expect(marker?.archiveFetchedAt).toBeInstanceOf(Date);

        const out = await lookupCadastreParcels(makeRequestContext('EDITOR'), ids(`${EK}.10.1`, `${EK}.10.9`, `${EK}.10.2`));
        expect(out).toMatchObject({ configured: true, unavailable: false, pending: [], notFound: [`${EK}.10.9`] });
        expect(out.features.map((f) => [f.properties.upi, f.properties.ekatte, f.properties.nusetype])).toEqual([
            [`${EK}.10.1`, EK, '2500'],
            [`${EK}.10.2`, EK, '2830'],
        ]);

        // The round trip 4326 → КС2005 → 4326 lands where the square started:
        // every corner of the source square is a vertex of the outline sent.
        out.features.forEach((feature, n) => {
            expect(feature.geometry.type).toBe('MultiPolygon');
            const coords = (feature.geometry.coordinates as number[][][][]).flat(2);
            for (const [lon, lat] of squares[n]) {
                const nearest = Math.min(...coords.map(([x, y]) => Math.hypot(x - lon, y - lat)));
                expect(nearest).toBeLessThan(1e-6);
            }
        });
    });

    test('a rebuild REPLACES the settlement\'s rows', async () => {
        await runCadastreLookupIndex({ ekatte: EK });
        await runCadastreLookupIndex({ ekatte: EK });
        expect(await testPrisma.cadastreLookupParcel.count({ where: { ekatte: EK } })).toBe(2);
        expect(await testPrisma.cadastreLookupSettlement.count({ where: { ekatte: EK } })).toBe(1);
    });
});
