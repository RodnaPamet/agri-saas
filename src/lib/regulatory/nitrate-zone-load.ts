/**
 * Load the official nitrate vulnerable zone boundary (#3525) from МОСВ's
 * shapefile into `NitrateZoneDesignation` / `NitrateZonePart`.
 *
 * Run by an operator through `dist/seed.mjs nitrate-zones --file <zip>`; the
 * file is downloaded by hand from МОСВ's nitrate-zone page, never fetched by
 * the server.
 *
 * ── What the file is, measured 2026-12-17 ──
 *
 * `shp Нитратно уязвими зони.zip`: three MultiPolygons («Северна», «Южна»,
 * «Югозападна зона»), 2,593 polygons, about a million points, ~67,400 km².
 * WGS 84 / UTM 35N per its `.prj`. Its `.dbf` is Windows-1251 and the zip
 * carries no `.cpg`, so names decode as mojibake unless one is supplied —
 * done below when absent. The attribute rows carry BEGINDATE 2010 / ENDDATE
 * 2014, stale beside geometry built in 2024 (its metadata says
 * `vulnerzones2024`), so validity comes from the ORDER, never from the file.
 * Alignment was checked against the Danube at five towns (Лом → Силистра):
 * the zone's northern edge sits on the river within ~100 m.
 *
 * ── How it loads ──
 *
 * One polygon per statement, reprojected, repaired only when invalid, and
 * subdivided (see `insertNitrateZonePolygonSql`). Repairing a whole zone in
 * one statement was OOM-killed on a test database.
 *
 * The new designation is written beside the current one under a temporary
 * `orderRef`, and only a short final transaction makes it current — so a load
 * that dies half-way leaves the previous boundary answering, and the leftover
 * rows are swept by the next run.
 */
import { createHash } from 'node:crypto';
import type { Polygon } from 'geojson';
import type { PrismaClient } from '@prisma/client';
import { assertShapefileUnpacksWithinCap, detectSridFromPrj, loadShpjs } from '@/lib/spatial/parse';
import { insertNitrateZonePolygonSql, nitrateZoneDesignationStatsSql } from '@/lib/db/geo';

export interface NitrateZoneDesignationInput {
    orderRef: string;
    sourceUrl: string;
    validFrom: Date;
    validUntil: Date;
}

/**
 * The designation in force: РД-900/21.10.2024 of the Minister of Environment
 * and Water, for four years. A new designation is a new constant here and a
 * new load — the boundary is a legal fact with a date, not a setting.
 */
export const NVZ_DESIGNATION_2024: NitrateZoneDesignationInput = {
    orderRef: 'РД-900/21.10.2024',
    sourceUrl:
        'https://www.moew.government.bg/bg/vodi/opazvane-na-vodite-ot-zamursyavane/zoni-za-zastita/nitratno-uyazvimi-zoni/',
    validFrom: new Date('2024-10-21T00:00:00Z'),
    validUntil: new Date('2028-10-21T00:00:00Z'),
};

const LOADING_SUFFIX = '#loading';

/**
 * How far the archive may unpack. The real file unpacks to 16.6 MB; 256 MB
 * leaves room for a finer future boundary while still refusing a zip bomb.
 * The file comes from an operator, but the inflate rule (#3389) does not ask
 * who supplied the bytes.
 */
export const NVZ_ARCHIVE_UNPACKED_LIMIT = 256 * 1024 * 1024;

export interface ParsedZone {
    name: string;
    polygons: Polygon[];
}

export interface ParsedZoneFile {
    sourceSrid: number;
    zones: ParsedZone[];
}

/**
 * Read the zipped shapefile into named zones of polygons, coordinates left in
 * the SOURCE projection — PostGIS reprojects on write, as the spatial import
 * does. A file without a recognisable `.prj` is refused rather than guessed:
 * a boundary in the wrong projection would put every farm on the wrong side.
 */
export async function readNitrateZoneShapefile(buffer: Buffer): Promise<ParsedZoneFile> {
    const JSZip = (await import('jszip')).default;
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).filter((n) => !zip.files[n]!.dir);
    const shpName = names.find((n) => n.toLowerCase().endsWith('.shp'));
    if (!shpName) throw new Error('nitrate-zones: the zip holds no .shp');
    const base = shpName.slice(0, -4);

    // Bounds the WHOLE archive's inflate before shpjs touches it, and reads
    // the `.prj` on the way.
    const { prjWkt } = await assertShapefileUnpacksWithinCap(zip, NVZ_ARCHIVE_UNPACKED_LIMIT);
    const sourceSrid = prjWkt ? detectSridFromPrj(prjWkt) : null;
    if (sourceSrid === null) {
        throw new Error('nitrate-zones: no .prj naming a known projection (UTM 35N or КС2005); refusing to guess');
    }
    for (const n of names) if (n.toLowerCase().endsWith('.prj')) zip.remove(n);
    if (!names.some((n) => n.toLowerCase().endsWith('.cpg'))) zip.file(`${base}.cpg`, 'windows-1251');

    const shp = await loadShpjs();
    let parsed = (await shp(await zip.generateAsync({ type: 'nodebuffer' }))) as unknown;
    if (Array.isArray(parsed)) parsed = parsed[0];
    const features = (parsed as { features?: unknown[] } | undefined)?.features ?? [];

    const byName = new Map<string, Polygon[]>();
    for (const raw of features) {
        const f = raw as { geometry?: { type?: string; coordinates?: unknown }; properties?: Record<string, unknown> };
        const name = String(f.properties?.NAME ?? f.properties?.name ?? '').trim() || 'Зона';
        const list = byName.get(name) ?? [];
        if (f.geometry?.type === 'Polygon') {
            list.push({ type: 'Polygon', coordinates: f.geometry.coordinates as Polygon['coordinates'] });
        } else if (f.geometry?.type === 'MultiPolygon') {
            for (const rings of f.geometry.coordinates as Polygon['coordinates'][]) {
                list.push({ type: 'Polygon', coordinates: rings });
            }
        }
        byName.set(name, list);
    }
    const zones = [...byName.entries()]
        .map(([name, polygons]) => ({ name, polygons }))
        .filter((z) => z.polygons.length > 0);
    if (zones.length === 0) throw new Error('nitrate-zones: the shapefile holds no polygons');
    return { sourceSrid, zones };
}

export interface NitrateZoneLoadResult {
    orderRef: string;
    skipped: boolean;
    zones: number;
    polygons: number;
    repaired: number;
    pieces: number;
    areaKm2: number;
}

export async function loadNitrateZones(
    db: PrismaClient,
    buffer: Buffer,
    designation: NitrateZoneDesignationInput = NVZ_DESIGNATION_2024,
    onProgress?: (done: number, total: number) => void,
): Promise<NitrateZoneLoadResult> {
    const fileSha256 = createHash('sha256').update(buffer).digest('hex');
    const existing = await db.nitrateZoneDesignation.findUnique({ where: { orderRef: designation.orderRef } });
    if (existing && existing.current && existing.fileSha256 === fileSha256) {
        return {
            orderRef: designation.orderRef,
            skipped: true,
            zones: 0,
            polygons: 0,
            repaired: 0,
            pieces: existing.partCount,
            areaKm2: existing.areaKm2,
        };
    }

    const file = await readNitrateZoneShapefile(buffer);
    const loadingRef = `${designation.orderRef}${LOADING_SUFFIX}`;
    // A previous run that died half-way left this behind; its pieces cascade.
    await db.nitrateZoneDesignation.deleteMany({ where: { orderRef: loadingRef } });
    const row = await db.nitrateZoneDesignation.create({
        data: {
            orderRef: loadingRef,
            sourceUrl: designation.sourceUrl,
            fileSha256,
            validFrom: designation.validFrom,
            validUntil: designation.validUntil,
            current: false,
        },
    });

    const total = file.zones.reduce((n, z) => n + z.polygons.length, 0);
    let done = 0;
    let repaired = 0;
    for (const zone of file.zones) {
        for (const polygon of zone.polygons) {
            const [r] = await db.$queryRaw<Array<{ repaired: boolean; pieces: number }>>(
                insertNitrateZonePolygonSql({
                    designationId: row.id,
                    zoneName: zone.name,
                    polygon,
                    sourceSrid: file.sourceSrid,
                }),
            );
            if (r?.repaired) repaired++;
            done++;
            if (onProgress && done % 200 === 0) onProgress(done, total);
        }
    }

    const [stats] = await db.$queryRaw<Array<{ partCount: number; areaKm2: number }>>(
        nitrateZoneDesignationStatsSql(row.id),
    );
    const partCount = Number(stats?.partCount ?? 0);
    const areaKm2 = Number(stats?.areaKm2 ?? 0);
    if (partCount === 0) {
        await db.nitrateZoneDesignation.delete({ where: { id: row.id } });
        throw new Error('nitrate-zones: nothing was written; the previous boundary stays current');
    }

    // The swap: old boundary out, new one current, in one short transaction.
    await db.$transaction([
        db.nitrateZoneDesignation.updateMany({ where: { current: true }, data: { current: false } }),
        db.nitrateZoneDesignation.deleteMany({ where: { orderRef: designation.orderRef } }),
        db.nitrateZoneDesignation.update({
            where: { id: row.id },
            data: { orderRef: designation.orderRef, current: true, partCount, areaKm2 },
        }),
    ]);

    return {
        orderRef: designation.orderRef,
        skipped: false,
        zones: file.zones.length,
        polygons: total,
        repaired,
        pieces: partCount,
        areaKm2: Math.round(areaKm2 * 10) / 10,
    };
}
