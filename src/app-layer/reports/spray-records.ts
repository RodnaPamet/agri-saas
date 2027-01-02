/**
 * A year's sprayings in the form of Regulation (EU) 2023/564: every product on
 * every field is one row of a file that a computer reads (#4141).
 *
 * The same lines as the БАБХ diary, which stays: that one is a PDF. The year is
 * the calendar year, which is what the regulation closes («before 31 January of
 * the year following the year of use»).
 */
import { Prisma } from '@prisma/client';

import { assertCanExport, assertCanRead } from '@/app-layer/policies/common';
import type { RequestContext } from '@/app-layer/types';
import { cropLabelForDocument, loadDocumentCropLabels } from '@/app-layer/reports/crop-label';
import { gatherFarmRecord, type FarmRecordData } from '@/app-layer/reports/pdf/farm-record-diary';
import { doseRate } from '@/lib/agro/dose-rate';
import { eppoCode } from '@/lib/agro/eppo-codes';
import { dayKeyInTz, FARM_TIME_ZONE } from '@/lib/calendar-day-key';
import { pointOnSurfaceLatSql, pointOnSurfaceLonSql } from '@/lib/db/geo';
import { runInTenantContext } from '@/lib/db-context';
import { csvDay, type CsvCell } from '@/lib/reports/csv';

/** What the regulation asks for and the line does not say. */
export type MissingFromRecord = 'registrationNo' | 'dose' | 'dosePerHa' | 'area' | 'place' | 'crop' | 'cropCode';

export interface SprayRecord {
    day: string;
    /** «07:30». Asked for only where the time matters, so never «missing». */
    startTime: string | null;
    productName: string;
    registrationNo: string | null;
    doseValue: number | null;
    doseUnit: string | null;
    /** In kilograms or litres a hectare, when the unit is a rate. */
    dosePerHa: { value: number; unit: 'кг/ха' | 'л/ха' } | null;
    treatedAreaHa: number | null;
    field: string | null;
    cadastralId: string | null;
    ekatte: string | null;
    landDistrict: string | null;
    lat: number | null;
    lon: number | null;
    crop: string | null;
    cropCode: string | null;
    growthStage: string | null;
    bbch: { from: number; to: number } | null;
    target: string | null;
    technique: string | null;
    operatorCertNo: string | null;
    missing: MissingFromRecord[];
}

export interface FieldPlace {
    id: string;
    cadastralId: string | null;
    ekatte: string | null;
    landDistrict: string | null;
    lat: number | null;
    lon: number | null;
    /** What the field is set to today, as the documents print it. */
    cropToday: string | null;
}

/** From August the work is for the next harvest. */
const harvestYear = (day: string) => Number(day.slice(0, 4)) + (Number(day.slice(5, 7)) >= 8 ? 1 : 0);

const round = (value: number, places: number) => Number(value.toFixed(places));

/** «Братене (BBCH 21–29)», «BBCH 31» or a bare «31». Other words name no code. */
export function bbchOf(stage: string | null): SprayRecord['bbch'] {
    const text = stage?.trim() ?? '';
    const codes = /BBCH[\s:]*(\d{1,2})(?:\s*[-–—]\s*(\d{1,2}))?(?!\d)/iu.exec(text) ?? /^(\d{1,2})(?:\s*[-–—]\s*(\d{1,2}))?$/u.exec(text);
    if (!codes) return null;
    const from = Number(codes[1]);
    const to = Number(codes[2] ?? codes[1]);
    return to < from ? null : { from, to };
}

function perHectare(value: number | null, unit: string | null): SprayRecord['dosePerHa'] {
    const rate = value === null || unit === null ? null : doseRate(value, unit);
    if (!rate) return null;
    return { value: round((rate.perDecare * 10) / 1000, 6), unit: rate.of === 'volume' ? 'л/ха' : 'кг/ха' };
}

export function sprayRecords(data: Pick<FarmRecordData, 'sprayLines' | 'fields'>, places: ReadonlyMap<string, FieldPlace>, today: string): SprayRecord[] {
    const cropBySheet = new Map(data.fields.map((field) => [field.parcelId, field.cropLabel]));
    return data.sprayLines.flatMap((line) => {
        if (!line.completedAt || !line.record) return [];
        const place = places.get(line.record.fieldId);
        const day = dayKeyInTz(line.completedAt, FARM_TIME_ZONE);
        // What was noted for that time; else the field's own crop, which is known to be
        // the same one only until the harvest it is for.
        const crop = cropBySheet.get(line.parcelId ?? '')
            ?? (harvestYear(day) === harvestYear(today) ? place?.cropToday ?? null : null);
        const row = {
            day,
            startTime: line.record.startTime,
            productName: line.productName,
            registrationNo: line.record.registrationNo?.trim() || null,
            doseValue: line.record.doseValue,
            doseUnit: line.record.doseUnit,
            dosePerHa: perHectare(line.record.doseValue, line.record.doseUnit),
            treatedAreaHa: line.treatedAreaHa ?? line.areaHa,
            field: line.place ?? null,
            cadastralId: place?.cadastralId ?? null,
            ekatte: place?.ekatte ?? null,
            landDistrict: place?.landDistrict ?? null,
            lat: place?.lat == null ? null : round(place.lat, 6),
            lon: place?.lon == null ? null : round(place.lon, 6),
            crop,
            cropCode: eppoCode(crop),
            growthStage: line.phenophase,
            bbch: bbchOf(line.phenophase),
            target: line.targetNote,
            technique: line.applicationTechnique,
            operatorCertNo: line.operatorCertNo,
        };
        const missing: MissingFromRecord[] = [];
        if (!row.registrationNo) missing.push('registrationNo');
        if (row.doseValue === null) missing.push('dose');
        // «2 %» says nothing of the amount on a hectare, which is what the annex asks for.
        else if (row.dosePerHa === null) missing.push('dosePerHa');
        if (row.treatedAreaHa === null) missing.push('area');
        if (!row.cadastralId && row.lat === null) missing.push('place');
        if (!row.crop) missing.push('crop');
        else if (!row.cropCode) missing.push('cropCode');
        return [{ ...row, missing }];
    });
}

/** Removed fields too: what was sprayed on them was still sprayed. */
async function placesOf(ctx: RequestContext, ids: readonly string[]): Promise<Map<string, FieldPlace>> {
    if (ids.length === 0) return new Map();
    const geometry = Prisma.sql`"geometry"`;
    const rows = await runInTenantContext(ctx, (db) => db.$queryRaw<Array<Omit<FieldPlace, 'cropToday'> & { cropType: string | null }>>(Prisma.sql`
        SELECT "id", "cadastralId", "ekatte", "landDistrict", "cropType",
               ${pointOnSurfaceLatSql(geometry)} AS "lat", ${pointOnSurfaceLonSql(geometry)} AS "lon"
        FROM "Parcel" WHERE "tenantId" = ${ctx.tenantId} AND "id" IN (${Prisma.join([...ids])})`));
    const labels = await loadDocumentCropLabels();
    return new Map(rows.map(({ cropType, ...row }) => [row.id, { ...row, cropToday: cropLabelForDocument(labels, cropType) }]));
}

/** Oldest first. Needs `reports.export`, which `gatherFarmRecord` asks for. */
export async function getSprayRecords(ctx: RequestContext, year: number): Promise<SprayRecord[]> {
    return recordsBetween(ctx, `${year}-01-01`, `${year}-12-31`);
}

/** One spraying's rows, the same as they are in its year. Empty for what is not a spraying. */
export async function getTreatmentSprayRecords(ctx: RequestContext, treatmentGroupId: string): Promise<SprayRecord[]> {
    assertCanRead(ctx);
    assertCanExport(ctx);
    const line = await runInTenantContext(ctx, (db) => db.operationParcel.findFirst({
        where: { tenantId: ctx.tenantId, status: 'DONE', completedAt: { not: null }, task: { treatmentGroupId, deletedAt: null } },
        select: { completedAt: true },
    }));
    if (!line?.completedAt) return [];
    const day = dayKeyInTz(line.completedAt, FARM_TIME_ZONE);
    return recordsBetween(ctx, day, day, treatmentGroupId);
}

async function recordsBetween(ctx: RequestContext, from: string, to: string, only?: string): Promise<SprayRecord[]> {
    const all = await gatherFarmRecord(ctx, { kind: 'farm', from, to });
    const data = only === undefined ? all : { ...all, sprayLines: all.sprayLines.filter((line) => line.record?.treatmentGroupId === only) };
    const ids = [...new Set(data.sprayLines.flatMap((line) => line.record?.fieldId ?? []))];
    return sprayRecords(data, await placesOf(ctx, ids), dayKeyInTz(new Date(), FARM_TIME_ZONE));
}

/** One table and nothing else in the file, so that a program can read it. */
const HEADINGS = [
    'Дата', 'Начален час', 'Препарат', 'Разрешение №', 'Доза', 'Мярка', 'Доза на хектар', 'Мярка на хектар', 'Третирана площ (ха)',
    'Парцел', 'Кадастрален №', 'ЕКАТТЕ', 'Землище', 'Географска ширина', 'Географска дължина',
    'Култура', 'Код на културата (EPPO)', 'Фенофаза', 'BBCH от', 'BBCH до', 'Вредител', 'Техника', 'Сертификат на приложителя',
];

export function sprayRecordRows(records: readonly SprayRecord[]): CsvCell[][] {
    return [
        HEADINGS,
        ...records.map((r): CsvCell[] => [
            csvDay(r.day),
            r.startTime,
            r.productName, r.registrationNo, r.doseValue, r.doseUnit, r.dosePerHa?.value, r.dosePerHa?.unit, r.treatedAreaHa,
            r.field, r.cadastralId, r.ekatte, r.landDistrict, r.lat, r.lon,
            r.crop, r.cropCode, r.growthStage, r.bbch?.from, r.bbch?.to, r.target, r.technique, r.operatorCertNo,
        ]),
    ];
}
