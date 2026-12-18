/**
 * The GPS-terminal pack (#3540, target 2; owner 2026-12-19: "generic
 * shapefile only"): a zip a tractor's guidance terminal can import from USB —
 * the parcels' boundaries and one AB line per parcel, as plain ESRI
 * shapefiles in WGS84 lon/lat, which every common terminal reads.
 *
 * The AB line runs along the parcel's longest straight edge (`ab-line.ts`).
 * A parcel whose outline PostGIS calls invalid is left out and named in the
 * README, as in the СЕУ pack: a terminal fed a self-crossing boundary draws
 * nonsense, and a silent repair would move the field's edge.
 */
import JSZip from 'jszip';
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { seuExportPartsSql } from '@/lib/db/geo';
import { abLineOf } from '@/lib/spatial/ab-line';
import {
    WGS84_PRJ,
    writeLineShapefile,
    writePolygonShapefile,
    type DbfField,
    type LineRecord,
    type PolygonRecord,
} from '@/lib/spatial/shapefile-writer';

export const BOUNDARY_FIELDS: DbfField[] = [
    { name: 'name', type: 'C', length: 80 },
    { name: 'area_ha', type: 'N', length: 12, decimals: 4 },
];

export const AB_FIELDS: DbfField[] = [
    { name: 'name', type: 'C', length: 80 },
    { name: 'length_m', type: 'N', length: 10, decimals: 1 },
    { name: 'heading', type: 'N', length: 6, decimals: 1 },
];

interface PartRow {
    parcelId: string;
    name: string;
    valid: boolean;
    reason: string | null;
    part: number;
    geojson: string;
    areaDka: number;
}

export interface TerminalPack {
    zip: Buffer;
    parcels: number;
    lines: number;
    skipped: Array<{ name: string; reason: string | null }>;
}

export async function buildTerminalExport(ctx: RequestContext, locationId: string | null, now: Date = new Date()): Promise<TerminalPack> {
    assertCanRead(ctx);
    const rows = await runInTenantContext(ctx, (db) => db.$queryRaw<PartRow[]>(seuExportPartsSql(ctx.tenantId, locationId)));
    const byParcel = new Map<string, PartRow[]>();
    for (const r of rows) byParcel.set(r.parcelId, [...(byParcel.get(r.parcelId) ?? []), r]);

    const boundaries: PolygonRecord[] = [];
    const lines: LineRecord[] = [];
    const skipped: TerminalPack['skipped'] = [];
    for (const parts of byParcel.values()) {
        const first = parts[0]!;
        if (!first.valid) {
            skipped.push({ name: first.name, reason: first.reason });
            continue;
        }
        let biggest: { ring: Array<[number, number]>; area: number } | null = null;
        for (const p of parts) {
            const rings = (JSON.parse(p.geojson) as { coordinates: Array<Array<[number, number]>> }).coordinates;
            const areaHa = Number(p.areaDka) / 10;
            boundaries.push({ rings, attributes: { name: p.name, area_ha: Math.round(areaHa * 10_000) / 10_000 } });
            if (!biggest || areaHa > biggest.area) biggest = { ring: rings[0]!, area: areaHa };
        }
        // One AB line per parcel, on its largest part: the line a driver sets.
        const ab = biggest ? abLineOf(biggest.ring) : null;
        if (ab) {
            lines.push({
                paths: [[ab.a, ab.b]],
                attributes: { name: first.name, length_m: Math.round(ab.lengthM * 10) / 10, heading: Math.round(ab.headingDeg * 10) / 10 },
            });
        }
    }

    const zip = new JSZip();
    const put = (base: string, files: { shp: Buffer; shx: Buffer; dbf: Buffer }) => {
        zip.file(`${base}.shp`, files.shp);
        zip.file(`${base}.shx`, files.shx);
        zip.file(`${base}.dbf`, files.dbf);
        zip.file(`${base}.prj`, WGS84_PRJ);
        zip.file(`${base}.cpg`, 'UTF-8');
    };
    put('boundaries', writePolygonShapefile(BOUNDARY_FIELDS, boundaries, now));
    put('ab_lines', writeLineShapefile(AB_FIELDS, lines, now));
    const text = [
        'Файлове за GPS навигация — Agrent',
        `Дата: ${now.toISOString().slice(0, 10)}`,
        `Парцели: ${byParcel.size - skipped.length} от ${byParcel.size}; AB линии: ${lines.length}`,
        '',
        'boundaries — границите на парцелите (площ в хектари, area_ha).',
        'ab_lines — по една AB линия на парцел, по най-дългия прав ръб на нивата;',
        '  length_m е дължината ѝ в метри, heading — посоката от A към B в градуси от север.',
        '',
        'Как: копирайте файловете на USB флашка и ги импортирайте от терминала като',
        'shapefile (граници и линии за насочване). Координатна система: WGS 84.',
        'Някои терминали искат файловете в своя папка — вижте ръководството на терминала.',
    ];
    if (skipped.length) {
        text.push('', 'Пропуснати парцели — очертанието им е невалидно (например се самопресича):');
        for (const s of skipped) text.push(`  - ${s.name}`);
    }
    zip.file('README.txt', `${text.join('\r\n')}\r\n`);
    return {
        zip: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
        parcels: byParcel.size - skipped.length,
        lines: lines.length,
        skipped,
    };
}
