/**
 * The СЕУ upload pack (#3540) against a real PostGIS: a valid parcel, a
 * self-crossing one, a two-part one and one of more than 5,000 points; what
 * the zip holds, read back through shpjs; what the README names; tenant
 * isolation.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

import JSZip from 'jszip';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { loadShpjs } from '@/lib/spatial/parse';
import { buildSeuExport, previewSeuExport } from '@/app-layer/usecases/seu-export';
import { MAX_TERMINAL_PACK_PARCELS } from '@/lib/spatial/limits';
import { buildTerminalExport } from '@/app-layer/usecases/terminal-export';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const TAG = randomUUID().slice(0, 8);
const TENANT_A = `seu-a-${TAG}`;
const TENANT_B = `seu-b-${TAG}`;

const square = (x: number, y: number, d = 0.004) => `POLYGON((${x} ${y}, ${x} ${y + d}, ${x + d} ${y + d}, ${x + d} ${y}, ${x} ${y}))`;
// A ring of 5,200 points around a circle.
const circle = (() => {
    const pts: string[] = [];
    for (let i = 0; i < 5200; i++) {
        const a = (2 * Math.PI * i) / 5200;
        pts.push(`${(24.4 + 0.002 * Math.cos(a)).toFixed(9)} ${(43.2 + 0.002 * Math.sin(a)).toFixed(9)}`);
    }
    pts.push(pts[0]!);
    return `POLYGON((${pts.join(', ')}))`;
})();

describe('СЕУ export — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[seu-export] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describeFn('СЕУ export — real PostGIS', () => {
    const A = makeRequestContext('AUDITOR', { tenantId: TENANT_A });
    const B = makeRequestContext('AUDITOR', { tenantId: TENANT_B });
    let locationId = '';

    async function parcel(name: string, wkt: string, opts: { cadastralId?: string; multi?: boolean } = {}) {
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","cadastralId","areaHa","geometry","createdAt","updatedAt")
             VALUES ($1,$2,$3,$4,$5, 10, ${opts.multi ? 'ST_GeomFromText($6, 4326)' : 'ST_Multi(ST_GeomFromText($6, 4326))'}, NOW(), NOW())`,
            randomUUID(), TENANT_A, locationId, name, opts.cadastralId ?? null, wkt,
        );
    }

    beforeAll(async () => {
        for (const id of [TENANT_A, TENANT_B]) await globalPrisma.tenant.create({ data: { id, name: id, slug: id } });
        locationId = (await globalPrisma.location.create({ data: { tenantId: TENANT_A, name: 'Loc' } })).id;
        await parcel('20688.80', square(24.30, 43.13));
        // A bow-tie: crosses itself. The check constraint on areaHa is not about validity.
        await parcel('15655-19', 'POLYGON((24.31 43.13, 24.314 43.134, 24.314 43.13, 24.31 43.134, 24.31 43.13))');
        await parcel('Две части', `MULTIPOLYGON(((24.32 43.13, 24.32 43.132, 24.322 43.132, 24.322 43.13, 24.32 43.13)), ((24.33 43.13, 24.33 43.132, 24.332 43.132, 24.332 43.13, 24.33 43.13)))`, { multi: true, cadastralId: '20688.13.7' });
        await parcel('Кръг', circle);
    });

    afterAll(async () => {
        await globalPrisma.parcel.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.location.deleteMany({ where: { tenantId: { in: [TENANT_A, TENANT_B] } } });
        await globalPrisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } }).catch(() => undefined);
        await globalPrisma.$disconnect();
    });

    it('the preview names what ДФЗ would refuse', async () => {
        const p = await previewSeuExport(A, locationId);
        expect(p.parcels).toBe(4);
        expect(p.records).toBe(3); // the valid square + the two parts
        expect(p.rejected.map((r) => [r.name, r.reason]).sort()).toEqual([
            ['15655-19', 'invalid-geometry'],
            ['Кръг', 'too-many-points'],
        ]);
    });

    it('the zip holds СЕУ-shaped files that read back, and a README naming the refused', async () => {
        const { zip } = await buildSeuExport(A, locationId, new Date('2026-12-18T10:00:00Z'));
        const z = await JSZip.loadAsync(zip);
        expect(Object.keys(z.files).sort()).toEqual(['README.txt', 'parcels.cpg', 'parcels.dbf', 'parcels.prj', 'parcels.shp', 'parcels.shx']);
        expect(await z.file('parcels.cpg')!.async('string')).toBe('UTF-8');
        expect(await z.file('parcels.prj')!.async('string')).toMatch(/^GEOGCS\["GCS_WGS_1984"/);

        const shp = await loadShpjs();
        const fc = (await shp(zip)) as unknown as { features: Array<{ geometry: { type: string }; properties: Record<string, unknown> }> };
        expect(fc.features).toHaveLength(3);
        expect(fc.features.every((f) => f.geometry.type === 'Polygon')).toBe(true);
        const square = fc.features.find((f) => f.properties.name === '20688.80')!;
        expect(square.properties).toMatchObject({ ekate: '20688', masiv: '80', label: '20688.80' });
        expect(Number(square.properties.virtual_ar)).toBeGreaterThan(100);
        const parts = fc.features.filter((f) => f.properties.name === 'Две части');
        expect(parts).toHaveLength(2);
        expect(parts[0]!.properties.masiv).toBe('13');

        const readme = await z.file('README.txt')!.async('string');
        expect(readme).toMatch(/15655-19: очертанието е невалидно/);
        expect(readme).toMatch(/Кръг: очертанието има над 5000 точки \(5201\)/);
        expect(readme).toMatch(/WGS 84/);
    });

    it('a farm-wide export includes every block; another farm sees nothing', async () => {
        expect((await previewSeuExport(A, null)).parcels).toBe(4);
        expect(await previewSeuExport(B, null)).toEqual({ parcels: 0, records: 0, rejected: [] });
        expect((await previewSeuExport(B, locationId)).parcels).toBe(0);
    });

    it('the GPS pack refuses more parcels than it can build, before reading any of them', async () => {
        // 1,001 with an outline. The other cases read the block above.
        const big = await globalPrisma.location.create({ data: { tenantId: TENANT_B, name: 'Голям' } });
        await globalPrisma.$executeRawUnsafe(
            `INSERT INTO "Parcel" ("id","tenantId","locationId","name","areaHa","geometry","createdAt","updatedAt")
             SELECT gen_random_uuid()::text, $1, $2, 'P' || n, 1,
                    ST_Multi(ST_MakeEnvelope(24.3, 43.1, 24.301, 43.101, 4326)), NOW(), NOW()
             FROM generate_series(1, $3::int) n`,
            TENANT_B, big.id, MAX_TERMINAL_PACK_PARCELS + 1,
        );
        await expect(buildTerminalExport(B, null)).rejects.toMatchObject({ code: 'TERMINAL_EXPORT_TOO_MANY_PARCELS' });
        await expect(buildTerminalExport(B, big.id)).rejects.toMatchObject({ code: 'TERMINAL_EXPORT_TOO_MANY_PARCELS' });
    });

    it('the GPS pack: boundaries and one AB line per parcel; only the invalid outline is left out', async () => {
        const pack = await buildTerminalExport(A, locationId, new Date('2026-12-19T10:00:00Z'));
        expect(pack.parcels).toBe(3);
        expect(pack.lines).toBe(3);
        expect(pack.skipped.map((s) => s.name)).toEqual(['15655-19']);
        const z = await JSZip.loadAsync(pack.zip);
        expect(Object.keys(z.files).sort()).toEqual([
            'README.txt',
            'ab_lines.cpg', 'ab_lines.dbf', 'ab_lines.prj', 'ab_lines.shp', 'ab_lines.shx',
            'boundaries.cpg', 'boundaries.dbf', 'boundaries.prj', 'boundaries.shp', 'boundaries.shx',
            'shutoff_zones.cpg', 'shutoff_zones.dbf', 'shutoff_zones.prj', 'shutoff_zones.shp', 'shutoff_zones.shx',
            'TASKDATA/', 'TASKDATA/TASKDATA.XML',
        ].sort());
        // The ISOBUS file: one partfield per exported parcel, each with an AB line.
        const task = await z.file('TASKDATA/TASKDATA.XML')!.async('string');
        expect(task.match(/<PFD /g)).toHaveLength(3);
        expect(task.match(/<GPN /g)).toHaveLength(3);
        const shp = await loadShpjs();
        const layers = (await shp(pack.zip)) as unknown as Array<{ fileName: string; features: Array<{ geometry: { type: string }; properties: Record<string, unknown> }> }>;
        const byName = Object.fromEntries(layers.map((l) => [l.fileName, l.features]));
        // The square, both parts of «Две части», and the 5,201-point circle —
        // a large outline is no problem for a terminal.
        expect(byName.boundaries!).toHaveLength(4);
        expect(byName.ab_lines!.every((f) => f.geometry.type === 'LineString')).toBe(true);
        const sq = byName.ab_lines!.find((f) => f.properties.name === '20688.80')!;
        // The square is 0.004° a side: ~445 m north–south, ~325 m east–west here.
        expect(Number(sq.properties.length_m)).toBeGreaterThan(440);
        expect([0, 180]).toContainEqual(Math.round(Number(sq.properties.heading)) % 360);
        const readme = await z.file('README.txt')!.async('string');
        expect(readme).toMatch(/15655-19/);
        // An outline is not a command to the machine, and the file says so (#4021).
        expect(readme).toContain('не спира машината');
        expect(readme).not.toMatch(/където машината спира|зони за изключване/);
    });
});
