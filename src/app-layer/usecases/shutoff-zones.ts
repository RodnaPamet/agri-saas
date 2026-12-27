/**
 * A parcel's shut-off zones along surface water (#3540 step 7; owner
 * 2026-12-19: water buffers, shapefile + ISOXML): where the driver must
 * switch the boom and the spreader off. An outline, not a command (#4021).
 *
 * The widths are the «Какво важи» card's (`getParcelLandRules`), never a
 * second reading of the orders: the no-fertiliser strip (ДЗЕС 4 or the
 * nitrate programme, the wider) and ДЗЕС 4's no-plant-protection strip. When
 * the two are equal it is one zone for both. A parcel whose width is not yet
 * known (no slope, or the water not measured) gets no zone and says why.
 */
import type { RequestContext } from '../types';
import { runInTenantContext } from '@/lib/db-context';
import { waterZoneSql } from '@/lib/db/geo';
import { KKKR_WATER_CODE_LIST } from '@/lib/regulatory/surface-water';
import { getParcelLandRules } from './parcel-land-rules';

export type ShutoffKind = 'both' | 'no-fertiliser' | 'no-spray';

export interface ShutoffZone {
    kind: ShutoffKind;
    metres: number;
    /** Outer rings clockwise, holes counter-clockwise, per polygon part. */
    polygons: Array<Array<Array<[number, number]>>>;
    areaM2: number;
}

export interface ParcelShutoffZones {
    status: 'zones' | 'none' | 'unknown';
    /** Why the width is unknown, when it is. */
    pending: Array<'water' | 'slope'>;
    /** The width assumed the parcel is in a nitrate zone, as the card says. */
    assumedInZone: boolean;
    zones: ShutoffZone[];
}

export async function getParcelShutoffZones(ctx: RequestContext, parcelId: string): Promise<ParcelShutoffZones> {
    const rules = await getParcelLandRules(ctx, parcelId);
    const w = rules.waterStrip;
    if (w.applies === 'no') return { status: 'none', pending: [], assumedInZone: false, zones: [] };
    if (w.applies !== 'yes' || w.metres === null) return { status: 'unknown', pending: w.pending, assumedInZone: false, zones: [] };

    const wanted: Array<{ kind: ShutoffKind; metres: number }> =
        w.noSprayMetres !== null && w.noSprayMetres === w.metres
            ? [{ kind: 'both', metres: w.metres }]
            : [
                  { kind: 'no-fertiliser', metres: w.metres },
                  ...(w.noSprayMetres !== null ? [{ kind: 'no-spray' as const, metres: w.noSprayMetres }] : []),
              ];

    const zones = await runInTenantContext(ctx, async (db) => {
        const osmLoad = await db.osmWaterLoad.findFirst({ where: { current: true }, select: { id: true } });
        const out: ShutoffZone[] = [];
        for (const z of wanted) { // guardrail-allow: n+1 — at most two widths per parcel
            const [row] = await db.$queryRaw<Array<{ geojson: string; areaM2: number }>>(
                waterZoneSql({ tenantId: ctx.tenantId, parcelId, kkkrCodes: KKKR_WATER_CODE_LIST, osmLoadId: osmLoad?.id ?? null, metres: z.metres }),
            );
            if (!row) continue;
            const g = JSON.parse(row.geojson) as { coordinates: Array<Array<Array<[number, number]>>> };
            out.push({ kind: z.kind, metres: z.metres, polygons: g.coordinates, areaM2: Number(row.areaM2) });
        }
        return out;
    });
    return { status: zones.length ? 'zones' : 'none', pending: [], assumedInZone: w.assumedInZone, zones };
}

/** What a zone is called on the terminal and in the README, in plain Bulgarian. */
export function shutoffLabel(z: { kind: ShutoffKind; metres: number }): string {
    const what = z.kind === 'both' ? 'Без торене и препарати' : z.kind === 'no-fertiliser' ? 'Без торене' : 'Без препарати';
    return `${what} (${z.metres} м)`;
}
