/**
 * «Какво важи» — which land rules apply to one parcel (roadmap step 4,
 * #3521): the nitrate-zone answer, the water near it and its slope, put
 * through `parcelRules`.
 *
 * Composition only. Each answer comes from its own usecase — and so through
 * its own tenant check and its own honesty rules — and the combining is the
 * pure function, unit-tested on its own. Nothing here measures; a client gets
 * the rules AND the inputs behind them, so it can say why.
 */
import type { RequestContext } from '../types';
import { getParcelNitrateZoneCoverage } from './nitrate-zone-coverage';
import { getParcelWaterStrips } from './water-strips';
import { getParcelSlope } from './parcel-slope';
import { nvzHalfForBox, parcelRules, type ParcelRules } from '@/lib/regulatory/parcel-rules';
import type { SlopeUnknownReason } from './parcel-slope';
import { DEM_ATTRIBUTION } from '@/lib/terrain/dem-tiles';

export interface ParcelLandRules extends ParcelRules {
    parcelId: string;
    inputs: {
        zone: { status: 'inside' | 'outside' | 'partial' | 'unknown'; zoneNames: string[] };
        slope: {
            status: 'measured' | 'unknown';
            /** `elevation-pending` fills in by itself once the daily tile job runs. */
            unknownReason: SlopeUnknownReason | null;
            medianDeg: number | null;
            medianPct: number | null;
            lowConfidence: boolean;
        };
        water: {
            status: 'measured' | 'unknown';
            nearest: { kind: string; name: string | null; distanceM: number; source: 'kkkr' | 'osm' } | null;
        };
    };
    /** Credits owed when the matching input is shown. */
    attribution: { osm: boolean; copernicus: string | null };
}

export async function getParcelLandRules(ctx: RequestContext, parcelId: string): Promise<ParcelLandRules> {
    // Sequential, not parallel: each opens its own tenant transaction, and
    // three at once would hold three pool connections for one card.
    const zone = await getParcelNitrateZoneCoverage(ctx, parcelId);
    const water = await getParcelWaterStrips(ctx, parcelId);
    const slope = await getParcelSlope(ctx, parcelId);

    const nearest = water.nearest[0] ?? null;
    const rules = parcelRules({
        zone: { status: zone.status, declaredInZone: zone.declaration?.inZone ?? null },
        slope: {
            status: slope.status,
            medianDeg: slope.medianDeg,
            medianPct: slope.medianPct,
            lowConfidence: slope.lowConfidence,
        },
        water: {
            status: water.status,
            nearestM: nearest ? nearest.distanceM : null,
            strips: water.strips,
        },
        half: nvzHalfForBox(slope.box),
    });

    return {
        ...rules,
        parcelId,
        inputs: {
            zone: { status: zone.status, zoneNames: zone.zoneNames },
            slope: {
                status: slope.status,
                unknownReason: slope.unknownReason,
                medianDeg: slope.medianDeg,
                medianPct: slope.medianPct,
                lowConfidence: slope.lowConfidence,
            },
            water: {
                status: water.status,
                nearest: nearest ? { kind: nearest.kind, name: nearest.name, distanceM: nearest.distanceM, source: nearest.source } : null,
            },
        },
        attribution: {
            osm: water.osmAttribution,
            copernicus: slope.status === 'measured' ? DEM_ATTRIBUTION : null,
        },
    };
}
