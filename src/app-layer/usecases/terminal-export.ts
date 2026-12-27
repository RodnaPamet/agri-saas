/**
 * The GPS-terminal pack (#3540, target 2; owner 2026-12-19: "generic
 * shapefile only"): a zip a tractor's guidance terminal can import from USB —
 * the parcels' boundaries and one AB line per parcel, as plain ESRI
 * shapefiles in WGS84 lon/lat, which every common terminal reads.
 *
 * The AB line runs along the parcel's longest straight edge (`ab-line.ts`).
 *
 * Step 7's rest (owner 2026-12-19: water buffers, shapefile + ISOXML): the
 * no-fertiliser and no-spray strips along surface water (`shutoff-zones.ts`, the «Какво важи»
 * widths) as `shutoff_zones`, and everything again as an ISOBUS
 * `TASKDATA/TASKDATA.XML` (`isoxml.ts`). They are OUTLINES. No terminal has
 * been tested with them, so nothing here may say that the machine stops by
 * itself (#4021): a driver who believes it sprays the water.
 * A parcel whose outline PostGIS calls invalid is left out and named in the
 * README, as in the СЕУ pack: a terminal fed a self-crossing boundary draws
 * nonsense, and a silent repair would move the field's edge.
 */
import JSZip from 'jszip';
import type { RequestContext } from '../types';
import { assertCanExport, assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { seuExportPartsSql } from '@/lib/db/geo';
import { codedBadRequest } from '@/lib/errors/types';
import { abLineOf } from '@/lib/spatial/ab-line';
import { MAX_TERMINAL_PACK_PARCELS } from '@/lib/spatial/limits';
import { writeTaskData, type IsoPartfield } from '@/lib/spatial/isoxml';
import { getParcelShutoffZones, shutoffLabel } from './shutoff-zones';
import { getParcelContourLine } from './contour-line';

const EDGE_LABEL = 'AB по ръба';
const CONTOUR_LABEL = 'AB по хоризонтала';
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

/** The shut-off zones along water (owner 2026-12-19): what, how wide, in words. */
export const ZONE_FIELDS: DbfField[] = [
    { name: 'name', type: 'C', length: 80 },
    { name: 'zone', type: 'C', length: 16 },
    { name: 'width_m', type: 'N', length: 4 },
    { name: 'label', type: 'C', length: 80 },
    { name: 'area_ha', type: 'N', length: 12, decimals: 4 },
];

export const AB_FIELDS: DbfField[] = [
    { name: 'name', type: 'C', length: 80 },
    /** EDGE (along the longest straight edge) or CONTOUR (across the slope, #3615). */
    { name: 'kind', type: 'C', length: 8 },
    { name: 'label', type: 'C', length: 40 },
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
    /** Shut-off zone polygons written (#3540 step 7). */
    zones: number;
    skipped: Array<{ name: string; reason: string | null }>;
    /** Parcels whose water strip width is not known yet, and why. */
    zonesPending: Array<{ name: string; pending: Array<'water' | 'slope'> }>;
}

export async function buildTerminalExport(ctx: RequestContext, locationId: string | null, now: Date = new Date()): Promise<TerminalPack> {
    assertCanRead(ctx);
    assertCanExport(ctx);
    const rows = await runInTenantContext(ctx, (db) => db.$queryRaw<PartRow[]>(seuExportPartsSql(ctx.tenantId, locationId)));
    const byParcel = new Map<string, PartRow[]>();
    for (const r of rows) byParcel.set(r.parcelId, [...(byParcel.get(r.parcelId) ?? []), r]);
    // Before the per-parcel reads below, which are what the cap bounds.
    if (byParcel.size > MAX_TERMINAL_PACK_PARCELS) {
        throw codedBadRequest(
            'TERMINAL_EXPORT_TOO_MANY_PARCELS',
            `A GPS pack holds at most ${MAX_TERMINAL_PACK_PARCELS} parcels. Download it for one block at a time.`,
            { max: MAX_TERMINAL_PACK_PARCELS, count: byParcel.size },
        );
    }

    const boundaries: PolygonRecord[] = [];
    const lines: LineRecord[] = [];
    const zoneRecords: PolygonRecord[] = [];
    const partfields: IsoPartfield[] = [];
    const skipped: TerminalPack['skipped'] = [];
    const zonesPending: TerminalPack['zonesPending'] = [];
    let assumedInZone = false;
    for (const parts of byParcel.values()) {
        const first = parts[0]!;
        if (!first.valid) {
            skipped.push({ name: first.name, reason: first.reason });
            continue;
        }
        let biggest: { ring: Array<[number, number]>; area: number } | null = null;
        const outline: Array<Array<[number, number]>>[] = [];
        let areaM2 = 0;
        for (const p of parts) {
            const rings = (JSON.parse(p.geojson) as { coordinates: Array<Array<[number, number]>> }).coordinates;
            const areaHa = Number(p.areaDka) / 10;
            boundaries.push({ rings, attributes: { name: p.name, area_ha: Math.round(areaHa * 10_000) / 10_000 } });
            outline.push(rings);
            areaM2 += areaHa * 10_000;
            if (!biggest || areaHa > biggest.area) biggest = { ring: rings[0]!, area: areaHa };
        }
        // One AB line per parcel, on its largest part: the line a driver sets.
        const ab = biggest ? abLineOf(biggest.ring) : null;
        const abLines: IsoPartfield['abLines'] = [];
        if (ab) {
            lines.push({
                paths: [[ab.a, ab.b]],
                attributes: { name: first.name, kind: 'EDGE', label: EDGE_LABEL, length_m: Math.round(ab.lengthM * 10) / 10, heading: Math.round(ab.headingDeg * 10) / 10 },
            });
            abLines.push({ name: `${EDGE_LABEL} ${first.name}`, a: ab.a, b: ab.b });
        }
        // Across the slope, on a parcel over ДЗЕС 5's 10 % (#3615): in addition.
        const contour = await getParcelContourLine(ctx, first.parcelId); // guardrail-allow: n+1 — one elevation read per parcel, an export
        if (contour) {
            lines.push({
                paths: [[contour.a, contour.b]],
                attributes: { name: first.name, kind: 'CONTOUR', label: CONTOUR_LABEL, length_m: Math.round(contour.lengthM * 10) / 10, heading: Math.round(contour.headingDeg * 10) / 10 },
            });
            abLines.push({ name: `${CONTOUR_LABEL} ${first.name}`, a: contour.a, b: contour.b });
        }
        // The shut-off zones along water — the «Какво важи» widths.
        const sz = await getParcelShutoffZones(ctx, first.parcelId); // guardrail-allow: n+1 — one rules read per parcel, an export
        if (sz.status === 'unknown') zonesPending.push({ name: first.name, pending: sz.pending });
        if (sz.assumedInZone) assumedInZone = true;
        for (const z of sz.zones) {
            zoneRecords.push({
                rings: z.polygons.flat(),
                attributes: {
                    name: first.name,
                    zone: z.kind.toUpperCase().replace('-', '_'),
                    width_m: z.metres,
                    label: shutoffLabel(z),
                    area_ha: Math.round((z.areaM2 / 10_000) * 10_000) / 10_000,
                },
            });
        }
        partfields.push({
            name: first.name,
            areaM2,
            boundary: outline,
            zones: sz.zones.map((z) => ({ designator: shutoffLabel(z), polygons: z.polygons })),
            abLines,
        });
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
    put('shutoff_zones', writePolygonShapefile(ZONE_FIELDS, zoneRecords, now));
    // ISOBUS terminals read the TASKDATA folder at the stick's root.
    zip.file('TASKDATA/TASKDATA.XML', writeTaskData({ partfields }));
    const text = [
        'Файлове за GPS навигация — Agrent',
        `Дата: ${now.toISOString().slice(0, 10)}`,
        `Парцели: ${byParcel.size - skipped.length} от ${byParcel.size}; AB линии: ${lines.length}`,
        '',
        'boundaries — границите на парцелите (площ в хектари, area_ha).',
        'ab_lines — AB линии: «AB по ръба» по най-дългия прав ръб на всяка нива, и на',
        '  нивите с наклон над 10 % още «AB по хоризонтала» — напряко на склона, срещу ерозия.',
        '  length_m е дължината в метри, heading — посоката от A към B в градуси от север.',
        'shutoff_zones — очертания на ивиците покрай реки, канали и водоеми, в които не се',
        '  тори или пръска:',
        '  «Без торене», «Без препарати» или и двете, с ширината в метри (width_m).',
        '  Ширините са тези от «Какво важи» за всеки парцел (ДЗЕС 4 и нитратната програма).',
        'TASKDATA/TASKDATA.XML — същото за ISOBUS терминали (ISO 11783-10): граници,',
        '  ивиците покрай водата и AB линии. Копирайте папката TASKDATA в корена на флашката.',
        '',
        'ВАЖНО: файлът показва къде са ивиците, но не спира машината. Спирайте торенето и',
        'пръскането сами, дори ако терминалът показва ивиците на екрана.',
        '',
        'Как: копирайте файловете на USB флашка и ги импортирайте от терминала като',
        'shapefile (граници и линии за насочване). Координатна система: WGS 84.',
        'Някои терминали искат файловете в своя папка — вижте ръководството на терминала.',
    ];
    if (assumedInZone) {
        text.push('', 'За някои парцели не знаем дали са в нитратно уязвима зона — ширината приема, че са.');
    }
    if (zonesPending.length) {
        text.push('', 'Без ивици във файла, защото ширината още не е ясна. Това не значи, че няма ограничение:');
        for (const z of zonesPending) {
            const why = z.pending.map((x) => (x === 'slope' ? 'няма наклон' : 'водата не е проверена')).join(', ');
            text.push(`  - ${z.name}${why ? ` (${why})` : ''}`);
        }
    }
    if (skipped.length) {
        text.push('', 'Пропуснати парцели — очертанието им е невалидно (например се самопресича):');
        for (const s of skipped) text.push(`  - ${s.name}`);
    }
    zip.file('README.txt', `${text.join('\r\n')}\r\n`);
    return {
        zip: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }),
        parcels: byParcel.size - skipped.length,
        lines: lines.length,
        zones: zoneRecords.length,
        skipped,
        zonesPending,
    };
}
