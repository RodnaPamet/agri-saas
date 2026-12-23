/**
 * «Полета по землища» (agrent-ios #807; owner 2026-12-20/21): the farm's
 * fields grouped by землище for one harvest year, and the sown area per year.
 *
 * Three rulings shape it:
 *   - A field's crop for a year is its `ParcelCropSeason` for that HARVEST
 *     year; for the CURRENT harvest year with none, its `Parcel.cropType`.
 *     An earlier year with no record has no crop («няма запис»).
 *   - The area for every year is TODAY's `Parcel.areaHa` — no area is kept
 *     per year — and the response says so (`areaIsToday`).
 *   - On the phone it lives inside «Карта», not a page of its own.
 *
 * The harvest year is the archive's: an autumn sowing belongs to the next
 * year's harvest, so October–December already count toward next year
 * (`currentHarvestYear`). A catch crop is a second record for one field and
 * year; it is listed, and its area counts under its crop, while the year's
 * total counts each field once.
 */
import type { RequestContext } from '../types';
import { assertCanRead, assertNotWithheld } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { fieldSettlement } from './cadastre-search';

/** Fields read at most; a farm with more is told the report is cut short. */
const MAX_FIELDS = 2_000;
/** Crop records read at most. */
const MAX_SEASONS = 20_000;

/** The harvest year a date falls in, in Sofia: October on is next year's. */
export function currentHarvestYear(now: Date = new Date()): number {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Sofia', year: 'numeric', month: 'numeric' })
        .formatToParts(now);
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    return month >= 10 ? year + 1 : year;
}

export interface DistrictField {
    id: string;
    locationId: string;
    name: string;
    displayName: string | null;
    areaHa: number | null;
    locality: string | null;
    /** Every crop for the year, in record order; empty when none is known. */
    crops: string[];
    /** Where the crop came from: the year's record, or today's crop. */
    cropSource: 'season' | 'current' | null;
}

export interface District {
    /** The ЕКАТТЕ when one is known, else null — `name` then carries it. */
    ekatte: string | null;
    /** The землище as the import named it («Дерманци (20688)»), or null. */
    name: string | null;
    areaHa: number;
    fields: DistrictField[];
}

export interface YearArea {
    year: number;
    /** The year's sown area: each field with a crop once. */
    areaHa: number;
    crops: Array<{ crop: string; areaHa: number }>;
}

export interface FieldsByDistrict {
    year: number;
    currentYear: number;
    /** Every year the farm has a record for, and the current one, newest first. */
    years: number[];
    districts: District[];
    areasByYear: YearArea[];
    /** Always true: past years are reckoned at today's areas. */
    areaIsToday: true;
    truncated: boolean;
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

export async function getFieldsByDistrict(
    ctx: RequestContext,
    options: { year?: number; now?: Date } = {},
): Promise<FieldsByDistrict> {
    assertCanRead(ctx);
    assertNotWithheld(ctx, 'reports.view');
    const currentYear = currentHarvestYear(options.now);
    const year = options.year ?? currentYear;

    const { parcels, seasons } = await runInTenantContext(ctx, async (db) => {
        const parcels = await db.parcel.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null, location: { deletedAt: null } },
            select: {
                id: true, locationId: true, name: true, displayName: true, areaHa: true,
                cropType: true, ekatte: true, cadastralId: true, landDistrict: true, locality: true,
            },
            orderBy: [{ name: 'asc' }, { id: 'asc' }],
            take: MAX_FIELDS + 1,
        });
        const seasons = await db.parcelCropSeason.findMany({
            where: { tenantId: ctx.tenantId, deletedAt: null, parcelId: { in: parcels.slice(0, MAX_FIELDS).map((p) => p.id) } },
            select: { parcelId: true, year: true, cropType: true },
            orderBy: [{ year: 'desc' }, { createdAt: 'asc' }, { id: 'asc' }],
            take: MAX_SEASONS,
        });
        return { parcels, seasons };
    });

    const truncated = parcels.length > MAX_FIELDS;
    const fields = parcels.slice(0, MAX_FIELDS);
    const byParcelYear = new Map<string, string[]>();
    const yearsSeen = new Set<number>([currentYear]);
    for (const s of seasons) {
        yearsSeen.add(s.year);
        const key = `${s.parcelId}|${s.year}`;
        const crop = s.cropType.trim();
        if (!crop) continue;
        byParcelYear.set(key, [...(byParcelYear.get(key) ?? []), crop]);
    }

    const cropsOf = (p: (typeof fields)[number], y: number): { crops: string[]; source: DistrictField['cropSource'] } => {
        const recorded = byParcelYear.get(`${p.id}|${y}`);
        if (recorded?.length) return { crops: recorded, source: 'season' };
        const today = p.cropType?.trim();
        if (y === currentYear && today) return { crops: [today], source: 'current' };
        return { crops: [], source: null };
    };

    // Districts for the asked year.
    const groups = new Map<string, District>();
    for (const p of fields) {
        const ekatte = fieldSettlement({ ekatte: p.ekatte, cadastralId: p.cadastralId, name: p.name })
            ?? p.landDistrict?.match(/\b([0-9]{5})\b/)?.[1] ?? null;
        const name = p.landDistrict?.trim() || null;
        const key = ekatte ?? (name ? `name:${name.toLowerCase()}` : 'none');
        const group = groups.get(key) ?? { ekatte, name, areaHa: 0, fields: [] };
        if (!group.name && name) group.name = name;
        const { crops, source } = cropsOf(p, year);
        const areaHa = p.areaHa == null ? null : Number(p.areaHa);
        group.fields.push({
            id: p.id, locationId: p.locationId, name: p.name, displayName: p.displayName,
            areaHa, locality: p.locality?.trim() || null, crops, cropSource: source,
        });
        group.areaHa = round(group.areaHa + (areaHa ?? 0));
        groups.set(key, group);
    }
    // Named землища first, alphabetically in Bulgarian; the fields naming none last.
    const districts = [...groups.values()].sort((a, b) => {
        if (!a.ekatte && !a.name) return 1;
        if (!b.ekatte && !b.name) return -1;
        return (a.name ?? a.ekatte ?? '').localeCompare(b.name ?? b.ekatte ?? '', 'bg');
    });

    // Sown area per year, at today's areas.
    const years = [...yearsSeen].sort((a, b) => b - a);
    const areasByYear: YearArea[] = years.map((y) => {
        let total = 0;
        const perCrop = new Map<string, number>();
        for (const p of fields) {
            const { crops } = cropsOf(p, y);
            if (!crops.length || p.areaHa == null) continue;
            const area = Number(p.areaHa);
            total += area;
            for (const crop of new Set(crops)) perCrop.set(crop, (perCrop.get(crop) ?? 0) + area);
        }
        return {
            year: y,
            areaHa: round(total),
            crops: [...perCrop.entries()]
                .map(([crop, areaHa]) => ({ crop, areaHa: round(areaHa) }))
                .sort((a, b) => b.areaHa - a.areaHa || a.crop.localeCompare(b.crop, 'bg')),
        };
    });

    return { year, currentYear, years, districts, areasByYear, areaIsToday: true, truncated };
}
