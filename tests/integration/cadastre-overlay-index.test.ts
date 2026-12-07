/**
 * The cadastre boundary OVERLAY against a real PostGIS (#3325).
 *
 * The unit test mocks `$queryRaw` and the Prisma `where`, so it proves the
 * usecase's decisions and nothing about the two queries they rest on. Both are
 * the kind that cannot be checked by reading them:
 *
 *   • the settlement resolution is RAW SQL with `&&` against
 *     `ST_MakeEnvelope`, and raw SQL bypasses Prisma's tenant filtering
 *     entirely — isolation is the explicit `"tenantId" = …` predicate and
 *     nothing else;
 *   • the parcel read is four comparisons on `Float?` columns that the
 *     `20261207090000_cadastre_lookup_parcel_bbox` migration adds, which a
 *     mock cannot tell apart from columns that do not exist.
 *
 * So the assertions are: a farm sees the boundaries around its OWN field, a
 * second farm in the SAME settlement sees nothing from the first one's extent,
 * the extent filter really narrows, and a NULL box is left out.
 *
 * All ЕКАТТЕ values, tenants and parcels exist only in this file, and the
 * global cadastre tables are cleared either side — `resetDatabase` never
 * touches global tables.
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
import { cadastreParcelsInViewport } from '@/app-layer/usecases/cadastre-overlay';
import type { Bbox } from '@/lib/geo/cadastre-parcels';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

jest.setTimeout(60_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `cad-a-${TAG}`;
const TENANT_B = `cad-b-${TAG}`;
/** A settlement code that exists only in this file. */
const EK = '12397';

/** The farm's own field, and the map extent around it. */
const FIELD = { lon: 25.5, lat: 42.7, d: 0.002 };
const VIEW: Bbox = [FIELD.lon - 0.001, FIELD.lat - 0.001, FIELD.lon + FIELD.d + 0.001, FIELD.lat + FIELD.d + 0.001];
/** An extent 1° east — inside Bulgaria, within the span cap, no field of ours. */
const ELSEWHERE: Bbox = [26.5, 42.7, 26.51, 42.71];

const RING = (lon: number, lat: number, d: number) =>
    `POLYGON((${lon} ${lat}, ${lon + d} ${lat}, ${lon + d} ${lat + d}, ${lon} ${lat + d}, ${lon} ${lat}))`;

const outline = (lon: number, lat: number, d: number) => ({
    type: 'MultiPolygon' as const,
    coordinates: [[[[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]]]],
});

/**
 * ALWAYS-RUNNING execution status. A skipped suite is indistinguishable from a
 * passing one, and a run gets *greener* by running less (CLAUDE.md, "Green is
 * not the same as executed").
 */
describe('cadastre overlay index — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) {
            console.warn(
                '\n[cadastre-overlay-index] SKIPPED — no database reachable.\n' +
                '  NOT verified: that the overlay\'s raw settlement query refuses\n' +
                '  another tenant\'s parcels (raw SQL bypasses Prisma tenant\n' +
                '  filtering), and that the four derived bbox columns the\n' +
                '  migration adds really narrow the read to the map extent.\n' +
                '  Set RLS_GUARDRAIL_REQUIRE_DB=1 in an environment that guarantees\n' +
                '  a database to make this a hard failure.\n',
            );
        }
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') {
            expect(DB_AVAILABLE).toBe(true);
        }
        expect(true).toBe(true);
    });
});

describeFn('cadastre overlay — real index, real spatial resolution', () => {
    const CTX_A = makeRequestContext('EDITOR', { tenantId: TENANT_A });
    const CTX_B = makeRequestContext('EDITOR', { tenantId: TENANT_B });

    async function clearGlobal() {
        await globalPrisma.cadastreLookupParcel.deleteMany({ where: { ekatte: EK } });
        await globalPrisma.cadastreLookupSettlement.deleteMany({ where: { ekatte: EK } });
    }

    beforeAll(async () => {
        await clearGlobal();
        for (const id of [TENANT_A, TENANT_B]) {
            await globalPrisma.tenant.create({ data: { id, name: `Tenant ${id}`, slug: id } });
        }
        // Both farms have a field in the SAME settlement, which is what makes
        // the isolation assertion mean something: tenant B is not refused for
        // want of coverage, it is refused for want of a field HERE.
        const where = [
            [TENANT_A, FIELD.lon, FIELD.lat] as const,
            [TENANT_B, 26.5, 42.7] as const,
        ];
        for (const [tenantId, lon, lat] of where) {
            const loc = await globalPrisma.location.create({ data: { tenantId, name: `Loc ${tenantId}` } });
            // Tenant A's field is the LIVE shape (#3422): `ekatte` NULL, no
            // cadastral number, and NAMED after its settlement and масив —
            // measured on production, that is every numbered field on the one
            // farm that has them. Tenant B's states its `ekatte` outright, so
            // the suite covers both ends of the fallback chain.
            const named = tenantId === TENANT_A;
            await globalPrisma.$executeRawUnsafe(
                `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","ekatte","geometry","createdAt","updatedAt")
                 VALUES ($1,$2,$3,$4,$5,$6, ST_Multi(ST_SetSRID(ST_GeomFromText($7), 4326)), NOW(), NOW())`,
                randomUUID(),
                tenantId,
                loc.id,
                named ? `${EK}.13` : `Field ${tenantId}`,
                5,
                named ? null : EK,
                RING(lon, lat, FIELD.d),
            );
        }

        // A fresh index for that settlement: one parcel over the farm's field,
        // one well away from it, and one whose outline never became usable.
        await globalPrisma.cadastreLookupSettlement.create({
            data: { ekatte: EK, archiveFetchedAt: new Date(), absent: false, parcelCount: 3, indexedAt: new Date() },
        });
        await globalPrisma.cadastreLookupParcel.createMany({
            data: [
                {
                    cadastralId: `${EK}.10.1`,
                    ekatte: EK,
                    geometry: outline(FIELD.lon, FIELD.lat, FIELD.d),
                    nusetype: '2500',
                    minLon: FIELD.lon,
                    minLat: FIELD.lat,
                    maxLon: FIELD.lon + FIELD.d,
                    maxLat: FIELD.lat + FIELD.d,
                },
                {
                    cadastralId: `${EK}.10.2`,
                    ekatte: EK,
                    geometry: outline(25.9, 43.1, FIELD.d),
                    nusetype: '2500',
                    minLon: 25.9,
                    minLat: 43.1,
                    maxLon: 25.9 + FIELD.d,
                    maxLat: 43.1 + FIELD.d,
                },
                // No usable outline ⇒ no box. The lookup answers `unavailable`
                // for this id; the overlay must leave it out rather than
                // mis-draw it.
                { cadastralId: `${EK}.10.3`, ekatte: EK, geometry: undefined, nusetype: null },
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

    it('derives coverage from the field NAME when it stores no ekatte', async () => {
        // The defect this closes: the coverage read asked the database for
        // `DISTINCT ekatte` and every live field has none, so the overlay
        // reported «no coverage» for every viewport — honestly and uselessly.
        // Asserted against the REAL query, because the derivation is in
        // TypeScript and the row shape it reads is the thing that changed.
        const out = await cadastreParcelsInViewport(CTX_A, VIEW);
        expect(out.noCoverage).toBe(false);
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${EK}.10.1`]);
    });

    it('draws the parcel over the farm’s own field, and nothing else in the settlement', async () => {
        const out = await cadastreParcelsInViewport(CTX_A, VIEW);
        expect(out).toMatchObject({ configured: true, noCoverage: false, pending: false, capped: false });
        // Only the parcel whose BOX touches the extent — the other two rows of
        // the same settlement are in the table and must not come back.
        expect(out.features.map((f) => f.properties.upi)).toEqual([`${EK}.10.1`]);
        expect(out.features[0].geometry.type).toMatch(/Polygon$/);
        expect(out.features[0].properties.ekatte).toBe(EK);
    });

    it('refuses another tenant the same extent, though it is in the same settlement', async () => {
        // The assertion that matters. The resolution is raw SQL, so Prisma's
        // tenant filtering is not involved at all: what keeps farm B out of
        // farm A's extent is the explicit predicate, measured here rather than
        // read off the query.
        const out = await cadastreParcelsInViewport(CTX_B, VIEW);
        expect(out.features).toEqual([]);
        expect(out.noCoverage).toBe(true);
    });

    it('is noCoverage where the farm has no field, with the index right there', async () => {
        const out = await cadastreParcelsInViewport(CTX_A, ELSEWHERE);
        expect(out).toMatchObject({ noCoverage: true, pending: false, unavailable: false });
        expect(out.features).toEqual([]);
    });

    it('finds its own settlement for the second farm from the second farm’s field', async () => {
        // The positive control for the two refusals above: tenant B is not
        // simply invisible to the resolution — asked about ITS OWN extent it
        // resolves the same settlement and reads the same index.
        const out = await cadastreParcelsInViewport(CTX_B, [26.499, 42.699, 26.503, 42.703]);
        expect(out.noCoverage).toBe(false);
        expect(out.pending).toBe(false);
    });

    it('has the four derived columns and the index the migration declares', async () => {
        const cols = await globalPrisma.$queryRawUnsafe<Array<{ column_name: string }>>(
            `SELECT column_name FROM information_schema.columns
             WHERE table_name = 'CadastreLookupParcel' AND column_name IN ('minLon','minLat','maxLon','maxLat')`,
        );
        expect(cols.map((c) => c.column_name).sort()).toEqual(['maxLat', 'maxLon', 'minLat', 'minLon']);
        const idx = await globalPrisma.$queryRawUnsafe<Array<{ indexname: string }>>(
            `SELECT indexname FROM pg_indexes WHERE tablename = 'CadastreLookupParcel'`,
        );
        // Without it every pan is a sequential scan of every indexed
        // settlement, which is the one thing the derived columns are for.
        expect(idx.map((i) => i.indexname)).toContain('CadastreLookupParcel_ekatte_minLon_maxLon_idx');
    });
});
