/**
 * Load OpenStreetMap surface water (roadmap step 2, #3521) from Geofabrik's
 * Bulgaria extract into `OsmWaterLoad` / `OsmWaterFeature`.
 *
 * Run by an operator: `dist/seed.mjs osm-water --file <zip>`. The file is
 * downloaded by hand from download.geofabrik.de, never fetched by the server,
 * for the nitrate zones' reason — a changed source should change answers only
 * when somebody chose to load it.
 *
 * ── What the file is, measured 2026-12-18 ──
 *
 * `bulgaria-latest-free.shp.zip`, 379 MB, unpacking to ~986 MB across 101
 * files. Only two layers are read: `gis_osm_waterways_free_1` (lines: 34,148
 * streams, 2,954 rivers, 2,853 drains, 1,647 canals) and
 * `gis_osm_water_a_free_1` (areas: water, reservoir, riverbank, wetland, …).
 * WGS84, UTF-8 (`.cpg`), no reprojection. Every other entry is skipped
 * WITHOUT being inflated — the extract is mostly roads and buildings.
 *
 * Kinds kept are `OSM_WATER_KINDS`; the raw `fclass` is stored and mapped at
 * read time, so changing what counts is a code change, not a reload.
 *
 * ODbL: the README says so, and every surface showing these rows credits
 * «© OpenStreetMap contributors».
 */
import { createHash } from 'node:crypto';
import type { Geometry } from 'geojson';
import type { PrismaClient } from '@prisma/client';
import type JSZip from 'jszip';
import { loadShpjs } from '@/lib/spatial/parse';
import { inflateWithinCap } from '@/lib/zip/inflate-within-cap';
import { insertOsmWaterFeaturesSql } from '@/lib/db/geo';
import { OSM_WATER_KINDS } from './surface-water';

const LAYERS = ['gis_osm_waterways_free_1', 'gis_osm_water_a_free_1'] as const;
const LAYER_FILE = /^(.*\/)?(gis_osm_waterways_free_1|gis_osm_water_a_free_1)\.(shp|dbf|prj|cpg)$/i;

/** Per entry. The largest water entry measured 20 MB; this refuses a bomb. */
export const OSM_WATER_ENTRY_LIMIT = 256 * 1024 * 1024;

const BATCH = 400;

export interface OsmWaterRow {
    osmId: string;
    kind: string;
    name: string | null;
    geometry: Geometry;
}

export interface ParsedOsmWater {
    dataAsOf: Date | null;
    rows: OsmWaterRow[];
    skipped: number;
}

function readmeDate(text: string): Date | null {
    const m = /data as of (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)/i.exec(text);
    return m ? new Date(m[1]!) : null;
}

/**
 * The two water layers as rows, keeping only the kinds that count. A zip
 * without both layers is refused: half the water would read as "no water".
 */
export async function readOsmWaterExtract(buffer: Buffer): Promise<ParsedOsmWater> {
    const JSZipLib = (await import('jszip')).default;
    const zip = await JSZipLib.loadAsync(buffer);
    const tooBig = (bytes: number) => new Error(`osm-water: an entry unpacks past ${OSM_WATER_ENTRY_LIMIT} bytes (${bytes})`);

    const picked = new JSZipLib();
    let dataAsOf: Date | null = null;
    const found = new Set<string>();
    for (const entry of Object.values(zip.files) as JSZip.JSZipObject[]) {
        if (entry.dir) continue;
        const base = entry.name.split('/').pop() ?? entry.name;
        if (/^readme$/i.test(base)) {
            const { bytes } = await inflateWithinCap(entry, 1024 * 1024, tooBig, true);
            dataAsOf = readmeDate((bytes ?? Buffer.alloc(0)).toString('utf8'));
            continue;
        }
        const m = LAYER_FILE.exec(entry.name);
        if (!m) continue; // never inflated
        const { bytes } = await inflateWithinCap(entry, OSM_WATER_ENTRY_LIMIT, tooBig, true);
        picked.file(base, bytes ?? Buffer.alloc(0));
        found.add(m[2]!.toLowerCase());
    }
    for (const layer of LAYERS) {
        if (!found.has(layer)) throw new Error(`osm-water: the zip holds no ${layer} layer`);
    }

    const shp = await loadShpjs();
    let parsed = (await shp(await picked.generateAsync({ type: 'nodebuffer' }))) as unknown;
    const collections = (Array.isArray(parsed) ? parsed : [parsed]) as Array<{ features?: unknown[] }>;

    const rows: OsmWaterRow[] = [];
    let skipped = 0;
    for (const fc of collections) {
        for (const raw of fc.features ?? []) {
            const f = raw as { geometry?: Geometry | null; properties?: Record<string, unknown> };
            const kind = String(f.properties?.fclass ?? '').trim();
            if (!f.geometry || !(kind in OSM_WATER_KINDS)) {
                skipped++;
                continue;
            }
            const name = String(f.properties?.name ?? '').trim();
            rows.push({ osmId: String(f.properties?.osm_id ?? '').trim(), kind, name: name || null, geometry: f.geometry });
        }
    }
    parsed = null;
    if (rows.length === 0) throw new Error('osm-water: no water features in the extract');
    return { dataAsOf, rows, skipped };
}

export interface OsmWaterLoadResult {
    skipped: boolean;
    features: number;
    leftOut: number;
    dataAsOf: Date | null;
}

export async function loadOsmWater(
    db: PrismaClient,
    buffer: Buffer,
    onProgress?: (done: number, total: number) => void,
): Promise<OsmWaterLoadResult> {
    const fileSha256 = createHash('sha256').update(buffer).digest('hex');
    const current = await db.osmWaterLoad.findFirst({ where: { current: true } });
    if (current && current.fileSha256 === fileSha256) {
        return { skipped: true, features: current.featureCount, leftOut: 0, dataAsOf: current.dataAsOf };
    }

    const parsed = await readOsmWaterExtract(buffer);
    // A previous run that died half-way left a non-current load; its rows cascade.
    await db.osmWaterLoad.deleteMany({ where: { current: false } });
    const load = await db.osmWaterLoad.create({ data: { fileSha256, dataAsOf: parsed.dataAsOf, current: false } });

    for (let i = 0; i < parsed.rows.length; i += BATCH) {
        await db.$executeRaw(insertOsmWaterFeaturesSql(load.id, parsed.rows.slice(i, i + BATCH)));
        if (onProgress && (i / BATCH) % 20 === 0) onProgress(Math.min(i + BATCH, parsed.rows.length), parsed.rows.length);
    }
    const featureCount = await db.osmWaterFeature.count({ where: { loadId: load.id } });
    if (featureCount === 0) {
        await db.osmWaterLoad.delete({ where: { id: load.id } });
        throw new Error('osm-water: nothing was written; the previous load stays current');
    }

    // The swap, then the old load goes: one current set of water at a time.
    await db.$transaction([
        db.osmWaterLoad.updateMany({ where: { current: true }, data: { current: false } }),
        db.osmWaterLoad.update({ where: { id: load.id }, data: { current: true, featureCount } }),
    ]);
    await db.osmWaterLoad.deleteMany({ where: { current: false } });

    return { skipped: false, features: featureCount, leftOut: parsed.skipped, dataAsOf: parsed.dataAsOf };
}
