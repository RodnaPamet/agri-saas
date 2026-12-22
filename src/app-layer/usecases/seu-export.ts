/**
 * The СЕУ upload pack (#3540, roadmap step 7; web only): a zip of a farm's or
 * a block's parcels as an ESRI shapefile, in the format ДФЗ's СЕУ itself
 * exports — read from a real export the owner supplied (2026-12-18): Polygon,
 * WGS84 lon/lat, dBASE III with UTF-8 text, and its 20 fields.
 *
 * Every rule ДФЗ's guide lists is checked BEFORE writing (valid geometry, at
 * most 5,000 points per polygon) and a parcel that fails is left out and
 * NAMED in the pack's README with the reason — never silently repaired,
 * because a repair changes the area the farmer declares.
 *
 * Only what we know is filled: name, label, ЕКАТТЕ, масив and area. The
 * other columns are kept, empty, so the file has СЕУ's own shape.
 */
import JSZip from 'jszip';
import type { RequestContext } from '../types';
import { assertCanRead, assertNotWithheld } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { seuBlocksPartsSql, seuExportPartsSql } from '@/lib/db/geo';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { ORTHO_FLAG } from './ortho-imagery';
import { fieldSettlement } from './cadastre-search';
import { WGS84_PRJ, writePolygonShapefile, type DbfField, type PolygonRecord } from '@/lib/spatial/shapefile-writer';

/** СЕУ's own export schema, field for field (#3540). */
export const SEU_FIELDS: DbfField[] = [
    { name: 'gid', type: 'N', length: 9 },
    { name: 'name', type: 'C', length: 80 },
    { name: 'virtual_ar', type: 'N', length: 24, decimals: 15 },
    { name: 'slope', type: 'N', length: 24, decimals: 15 },
    { name: 'fill_color', type: 'C', length: 80 },
    { name: 'border_col', type: 'C', length: 80 },
    { name: 'label', type: 'C', length: 80 },
    { name: 'ekate', type: 'C', length: 80 },
    { name: 'virtual_ek', type: 'C', length: 80 },
    { name: 'masiv', type: 'C', length: 80 },
    { name: 'number', type: 'C', length: 254 },
    { name: 'category', type: 'C', length: 80 },
    { name: 'virtual_ca', type: 'C', length: 80 },
    { name: 'area_type', type: 'C', length: 80 },
    { name: 'virtual_nt', type: 'C', length: 80 },
    { name: 'mestnost', type: 'C', length: 80 },
    { name: 'document_a', type: 'N', length: 24, decimals: 15 },
    { name: 'allowable_', type: 'N', length: 24, decimals: 15 },
    { name: 'allowabl_1', type: 'C', length: 80 },
    { name: 'block', type: 'C', length: 80 },
];

/** ДФЗ: more points than this in one polygon is refused on upload. */
export const SEU_MAX_POINTS = 5000;

export type SeuRejection = 'invalid-geometry' | 'too-many-points';

export interface SeuPreview {
    parcels: number;
    records: number;
    rejected: Array<{ parcelId: string; name: string; reason: SeuRejection; detail: string | null }>;
}

interface PartRow {
    parcelId: string;
    name: string;
    ekatte: string | null;
    cadastralId: string | null;
    valid: boolean;
    reason: string | null;
    part: number;
    nPoints: number;
    geojson: string;
    areaDka: number;
}

/** «20688.80», «15655-19» or a cadastral id «20688.80.12» → the масив. */
export function masivOf(cadastralId: string | null, name: string): string | null {
    for (const s of [cadastralId, name]) {
        const m = s?.trim().match(/^\d{5}[.\-](\d{1,4})(?:[.\-]|$)/);
        if (m) return m[1]!;
    }
    return null;
}

/** Whose outlines these are: the farm's parcels, or МЗХ physical blocks. */
type Source = 'parcels' | 'blocks';

function plan(rows: PartRow[], source: Source = 'parcels') {
    const byParcel = new Map<string, PartRow[]>();
    for (const r of rows) byParcel.set(r.parcelId, [...(byParcel.get(r.parcelId) ?? []), r]);
    const records: PolygonRecord[] = [];
    const rejected: SeuPreview['rejected'] = [];
    let gid = 0;
    for (const parts of byParcel.values()) {
        const first = parts[0]!;
        if (!first.valid) {
            rejected.push({ parcelId: first.parcelId, name: first.name, reason: 'invalid-geometry', detail: first.reason });
            continue;
        }
        const tooBig = parts.find((p) => Number(p.nPoints) > SEU_MAX_POINTS);
        if (tooBig) {
            rejected.push({ parcelId: first.parcelId, name: first.name, reason: 'too-many-points', detail: String(tooBig.nPoints) });
            continue;
        }
        const ekatte = fieldSettlement({ ekatte: first.ekatte, cadastralId: first.cadastralId, name: first.name });
        for (const p of parts) {
            const g = JSON.parse(p.geojson) as { coordinates: Array<Array<[number, number]>> };
            records.push({
                rings: g.coordinates,
                attributes: {
                    gid: ++gid,
                    name: p.name,
                    label: p.name,
                    virtual_ar: Math.round(Number(p.areaDka) * 1000) / 1000,
                    ekate: ekatte,
                    // A ФБ's number is its own field, not a масив (#3629).
                    masiv: source === 'blocks' ? null : masivOf(p.cadastralId, p.name),
                    block: source === 'blocks' ? p.name : null,
                },
            });
        }
    }
    return { parcels: byParcel.size, records, rejected };
}

async function readParts(ctx: RequestContext, locationId: string | null): Promise<PartRow[]> {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'reports.export');
    return runInTenantContext(ctx, (db) => db.$queryRaw<PartRow[]>(seuExportPartsSql(ctx.tenantId, locationId)));
}

export async function previewSeuExport(ctx: RequestContext, locationId: string | null): Promise<SeuPreview> {
    const p = plan(await readParts(ctx, locationId));
    return { parcels: p.parcels, records: p.records.length, rejected: p.rejected };
}

const REASON_BG: Record<SeuRejection, string> = {
    'invalid-geometry': 'очертанието е невалидно (например се самопресича)',
    'too-many-points': 'очертанието има над 5000 точки',
};

/** The zip itself: Latin file names, no dots but the extension (ДФЗ's rule). */
export async function buildSeuExport(
    ctx: RequestContext,
    locationId: string | null,
    now: Date = new Date(),
): Promise<{ zip: Buffer; preview: SeuPreview }> {
    return zipPack(plan(await readParts(ctx, locationId)), now, 'Парцели');
}

// ── Any set of МЗХ physical blocks (#3629) ────────────────────────────────

/** At most this many ФБ in one pack. */
export const SEU_BLOCKS_MAX = 200;

export interface SeuBlockInput {
    id: string;
    geometry: unknown;
}

async function readBlockParts(ctx: RequestContext, blocks: readonly SeuBlockInput[]): Promise<PartRow[]> {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'reports.export');
    // The ФБ come from the orthophoto map, which is behind this flag.
    await assertFeatureEnabled(ORTHO_FLAG, ctx.userId);
    return runInTenantContext(ctx, (db) => db.$queryRaw<PartRow[]>(seuBlocksPartsSql(blocks)));
}

/**
 * What the СЕУ pack for the selected ФБ would hold (owner, 2026-12-19: «the
 * СЕУ download set of files needs to be able to be drawn for any set of fields
 * selected on the map»). The outlines are the ones the client drew from our
 * МЗХ proxy (`/ortho/blocks`, `/ortho/blocks/search`) — re-fetching up to 200
 * from the Ministry at 6–12 s each is not a download anyone waits for — and
 * they are checked and measured here as a parcel's are.
 */
export async function previewSeuBlocks(ctx: RequestContext, blocks: readonly SeuBlockInput[]): Promise<SeuPreview> {
    const p = plan(await readBlockParts(ctx, blocks), 'blocks');
    return { parcels: p.parcels, records: p.records.length, rejected: p.rejected };
}

export async function buildSeuBlocks(
    ctx: RequestContext,
    blocks: readonly SeuBlockInput[],
    now: Date = new Date(),
): Promise<{ zip: Buffer; preview: SeuPreview }> {
    return zipPack(plan(await readBlockParts(ctx, blocks), 'blocks'), now, 'Физически блокове');
}

async function zipPack(
    p: ReturnType<typeof plan>,
    now: Date,
    what: 'Парцели' | 'Физически блокове',
): Promise<{ zip: Buffer; preview: SeuPreview }> {
    const files = writePolygonShapefile(SEU_FIELDS, p.records, now);
    const zip = new JSZip();
    zip.file('parcels.shp', files.shp);
    zip.file('parcels.shx', files.shx);
    zip.file('parcels.dbf', files.dbf);
    zip.file('parcels.prj', WGS84_PRJ);
    zip.file('parcels.cpg', 'UTF-8');
    const lines = [
        'Файлове за СЕУ — Agrent',
        `Дата: ${now.toISOString().slice(0, 10)}`,
        `${what}: ${p.parcels - p.rejected.length} от ${p.parcels} (записи: ${p.records.length})`,
        'Координатна система: WGS 84 (географски координати) — изберете я при качването в СЕУ.',
        'Площта (virtual_ar) е в декари, изчислена от очертанието.',
    ];
    if (what === 'Физически блокове') lines.push('Очертанията са на физическите блокове на МЗХ — начертайте в тях парцелите, които заявявате.');
    if (p.rejected.length) {
        lines.push('', `Пропуснати ${what === 'Парцели' ? 'парцели' : 'блокове'} — поправете очертанието и изтеглете отново:`);
        for (const r of p.rejected) lines.push(`  - ${r.name}: ${REASON_BG[r.reason]}${r.reason === 'too-many-points' ? ` (${r.detail})` : ''}`);
    }
    zip.file('README.txt', `${lines.join('\r\n')}\r\n`);
    return {
        zip: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
        preview: { parcels: p.parcels, records: p.records.length, rejected: p.rejected },
    };
}
