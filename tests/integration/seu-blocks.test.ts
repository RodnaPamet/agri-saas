/**
 * The СЕУ pack for МЗХ physical blocks selected on the orthophoto map
 * (#3629): the outlines as the client drew them, checked and measured in
 * PostGIS as a parcel's are, written with `block` = the ФБ number.
 */
import * as dotenv from 'dotenv';
import path from 'node:path';
dotenv.config({ path: path.resolve(__dirname, '../../.env.test') });

const assertFeatureEnabled = jest.fn(async () => undefined);
jest.mock('@/lib/feature-flags', () => ({
    ...jest.requireActual('@/lib/feature-flags'),
    assertFeatureEnabled: (...a: unknown[]) => assertFeatureEnabled(...(a as [])),
}));

import JSZip from 'jszip';
import { DB_AVAILABLE } from './db-helper';
import { makeRequestContext } from '../helpers/make-context';
import { loadShpjs } from '@/lib/spatial/parse';
import { buildSeuBlocks, previewSeuBlocks } from '@/app-layer/usecases/seu-export';
import { SeuBlocksBodySchema } from '@/app-layer/schemas/seu-export.schemas';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
jest.setTimeout(120_000);

const square = (x: number, y: number, d = 0.004) => ({
    type: 'Polygon',
    coordinates: [[[x, y], [x, y + d], [x + d, y + d], [x + d, y], [x, y]]],
});
// Self-intersecting: a bow tie.
const bowtie = { type: 'Polygon', coordinates: [[[24.5, 43.2], [24.504, 43.204], [24.504, 43.2], [24.5, 43.204], [24.5, 43.2]]] };

describe('СЕУ blocks — execution status', () => {
    it('reports whether the DB-backed assertions actually ran', () => {
        if (!DB_AVAILABLE) console.warn('\n[seu-blocks] SKIPPED — no database reachable.\n');
        if (process.env.RLS_GUARDRAIL_REQUIRE_DB === '1') expect(DB_AVAILABLE).toBe(true);
        expect(true).toBe(true);
    });
});

describe('the selection body', () => {
    it('takes 1–200 ФБ with a PHBIDENT and a polygon', () => {
        expect(SeuBlocksBodySchema.safeParse({ blocks: [{ id: '56722-1346', geometry: square(24.4, 43.2) }] }).success).toBe(true);
        expect(SeuBlocksBodySchema.safeParse({ blocks: [] }).success).toBe(false);
        expect(SeuBlocksBodySchema.safeParse({ blocks: [{ id: 'nope', geometry: square(24.4, 43.2) }] }).success).toBe(false);
        expect(SeuBlocksBodySchema.safeParse({ blocks: [{ id: '56722-1', geometry: { type: 'Point', coordinates: [1, 2] } }] }).success).toBe(false);
        const many = Array.from({ length: 201 }, (_, i) => ({ id: `56722-${i + 1}`, geometry: square(24.4, 43.2) }));
        expect(SeuBlocksBodySchema.safeParse({ blocks: many }).success).toBe(false);
    });
});

describeFn('СЕУ blocks — real PostGIS', () => {
    const ctx = makeRequestContext('AUDITOR', { tenantId: 'seu-blocks' });
    const blocks = [
        { id: '56722-1346', geometry: square(24.4, 43.2) },
        { id: '56722-1555', geometry: { type: 'MultiPolygon', coordinates: [square(24.41, 43.2).coordinates, square(24.42, 43.2).coordinates] } },
        { id: '56722-1608', geometry: bowtie },
    ];

    it('previews: three ФБ, the bow tie refused, the two-part one as two records', async () => {
        const p = await previewSeuBlocks(ctx, blocks);
        expect(p.parcels).toBe(3);
        expect(p.records).toBe(3);
        expect(p.rejected).toEqual([expect.objectContaining({ parcelId: '56722-1608', name: '56722-1608', reason: 'invalid-geometry' })]);
        expect(assertFeatureEnabled).toHaveBeenCalledWith('agro.orthophoto', ctx.userId);
    });

    it('writes the ФБ number as `block`, its ЕКАТТЕ, no масив, and the area in dka', async () => {
        const { zip } = await buildSeuBlocks(ctx, blocks, new Date('2026-12-19T10:00:00Z'));
        const files = await JSZip.loadAsync(zip);
        const readme = await files.file('README.txt')!.async('string');
        expect(readme).toContain('Физически блокове: 2 от 3');
        expect(readme).toContain('56722-1608');
        const shp = await loadShpjs();
        const geo = (await shp(zip)) as { features: Array<{ properties: Record<string, unknown> }> };
        const first = geo.features.find((f) => f.properties.name === '56722-1346')!;
        expect(first.properties.block).toBe('56722-1346');
        expect(first.properties.ekate).toBe('56722');
        expect(String(first.properties.masiv ?? '').trim()).toBe('');
        // 0.004° square at 43.2°N ≈ 0.3245 km × 0.4448 km ≈ 144 dka.
        expect(Number(first.properties.virtual_ar)).toBeGreaterThan(130);
        expect(Number(first.properties.virtual_ar)).toBeLessThan(160);
    });
});
