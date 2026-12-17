/**
 * The surface water near a parcel and the no-fertiliser strips along it
 * (roadmap step 2, #3521).
 *
 * Two sources, in the owner's order (2026-12-18): the cadastre's own water
 * parcels first, then OpenStreetMap for what the cadastre does not parcel
 * separately. Both are measured together on the server, so web and phone show
 * one answer.
 *
 * What it does NOT say is which strip APPLIES. That depends on the slope
 * (ДЗЕС 4: 5 m up to 5%, 10 m up to 10%, 50 m beyond; the nitrate programme
 * in degrees), which is the roadmap's next step. Until then the answer gives
 * the parcel area within each of the three widths and says the choice is
 * pending — never a guessed width.
 *
 * Each source reports whether it actually LOOKED, so "no water near" is never
 * confused with "nothing checked": the cadastre only covers settlements it has
 * indexed, and OSM only once loaded.
 */
import type { RequestContext } from '../types';
import { assertCanRead } from '../policies/common';
import { runInTenantContext } from '@/lib/db-context';
import { codedNotFound } from '@/lib/errors/types';
import { waterStripsSql } from '@/lib/db/geo';
import { fieldSettlement } from './cadastre-search';
import {
    KKKR_WATER_CODE_LIST,
    STRIP_METRES,
    waterKindOf,
    type WaterKind,
} from '@/lib/regulatory/surface-water';

export interface NearbyWater {
    source: 'kkkr' | 'osm';
    kind: WaterKind;
    name: string | null;
    /** Metres from the parcel's edge; 0 when the water touches or crosses it. */
    distanceM: number;
}

export interface WaterStrips {
    parcelId: string;
    status: 'measured' | 'unknown';
    unknownReason: 'no-outline' | 'invalid-outline' | null;
    outlineRepaired: boolean;
    parcelAreaHa: number | null;
    /** Nearest first, within 50 m, at most five. Empty is "none found". */
    nearest: NearbyWater[];
    /** The parcel area within each width of any counted water. */
    strips: Array<{ metres: (typeof STRIP_METRES)[number]; areaHa: number }>;
    /** Which strip applies depends on the slope — the next roadmap step. */
    widthPending: 'slope';
    sources: {
        /** `checked`: the parcel's settlement is indexed. Water just over a settlement line is not. */
        cadastre: 'checked' | 'not-indexed' | 'no-settlement';
        osm: 'checked' | 'not-loaded';
        osmDataAsOf: string | null;
    };
    /** OSM rows contributed: the surface must credit «© OpenStreetMap contributors». */
    osmAttribution: boolean;
}

interface StripRow {
    repaired: boolean;
    parcelM2: number | null;
    nearest: Array<{ source: 'kkkr' | 'osm'; ref: string; raw: string; name: string | null; distanceM: number }>;
    m2Within5: number;
    m2Within10: number;
    m2Within50: number;
}

const ha = (m2: number) => Math.round((m2 / 10_000) * 10_000) / 10_000;

export async function getParcelWaterStrips(ctx: RequestContext, parcelId: string): Promise<WaterStrips> {
    assertCanRead(ctx);
    return runInTenantContext(ctx, async (db) => {
        const parcel = await db.parcel.findFirst({
            where: { id: parcelId, tenantId: ctx.tenantId, deletedAt: null },
            select: { id: true, name: true, ekatte: true, cadastralId: true },
        });
        if (!parcel) throw codedNotFound('PARCEL_NOT_FOUND', 'Parcel not found.');

        const osmLoad = await db.osmWaterLoad.findFirst({
            where: { current: true },
            select: { id: true, dataAsOf: true },
        });
        const settlement = fieldSettlement({ ekatte: parcel.ekatte, cadastralId: parcel.cadastralId, name: parcel.name });
        const indexed = settlement
            ? await db.cadastreLookupSettlement.findFirst({ where: { ekatte: settlement, absent: false }, select: { id: true } })
            : null;
        const sources: WaterStrips['sources'] = {
            cadastre: !settlement ? 'no-settlement' : indexed ? 'checked' : 'not-indexed',
            osm: osmLoad ? 'checked' : 'not-loaded',
            osmDataAsOf: osmLoad?.dataAsOf?.toISOString() ?? null,
        };

        const unknown = (reason: 'no-outline' | 'invalid-outline', repaired = false): WaterStrips => ({
            parcelId,
            status: 'unknown',
            unknownReason: reason,
            outlineRepaired: repaired,
            parcelAreaHa: null,
            nearest: [],
            strips: [],
            widthPending: 'slope',
            sources,
            osmAttribution: false,
        });

        const rows = await db.$queryRaw<StripRow[]>(
            waterStripsSql({ tenantId: ctx.tenantId, parcelId, kkkrCodes: KKKR_WATER_CODE_LIST, osmLoadId: osmLoad?.id ?? null }),
        );
        const row = rows[0];
        if (!row) return unknown('no-outline');
        const parcelM2 = row.parcelM2 === null ? 0 : Number(row.parcelM2);
        if (!(parcelM2 > 0)) return unknown('invalid-outline', row.repaired);

        const nearest: NearbyWater[] = (row.nearest ?? []).map((n) => ({
            source: n.source,
            kind: waterKindOf(n.source, n.raw),
            name: n.name,
            distanceM: Math.round(Number(n.distanceM) * 10) / 10,
        }));
        const clip = (m2: number) => ha(Math.min(Math.max(Number(m2 ?? 0), 0), parcelM2));

        return {
            parcelId,
            status: 'measured',
            unknownReason: null,
            outlineRepaired: row.repaired,
            parcelAreaHa: ha(parcelM2),
            nearest,
            strips: [
                { metres: 5, areaHa: clip(row.m2Within5) },
                { metres: 10, areaHa: clip(row.m2Within10) },
                { metres: 50, areaHa: clip(row.m2Within50) },
            ],
            widthPending: 'slope',
            sources,
            osmAttribution: nearest.some((n) => n.source === 'osm'),
        };
    });
}
