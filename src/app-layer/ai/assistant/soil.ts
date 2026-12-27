/**
 * «Какво е pH на Юг 1?» — the farm's own laboratory results, as the assistant
 * reads them (#4012). Each figure goes with its unit, because a number without
 * one is what a wrong dose is made of; the note a person wrote does not go.
 */
import { SOIL_UNIT_LABELS, SOIL_VALUE_NAMES, type SoilAnalysis, type SoilValueName } from '@/lib/agriculture/soil-analysis';
import { listSoilAnalyses } from '@/app-layer/usecases/parcel-soil-analysis';
import { listParcelPlaceOptions } from '@/app-layer/usecases/parcel';
import type { RequestContext } from '@/app-layer/types';

import { resolveAgainst, type Unresolved } from './place';

const LIMIT = 20;

/** The words of the form, so the answer uses them too. */
const NAMES: Readonly<Record<SoilValueName, { name: string; unit: string | null }>> = {
    phWater: { name: 'pH във вода', unit: null },
    phKcl: { name: 'pH в KCl', unit: null },
    humusPct: { name: 'хумус', unit: '%' },
    mineralNitrogen: { name: 'минерален азот', unit: 'mg/kg' },
    totalNitrogenPct: { name: 'общ азот', unit: '%' },
    phosphorus: { name: 'фосфор', unit: null },
    potassium: { name: 'калий', unit: null },
};

function measured(analysis: SoilAnalysis): { what: string; value: number; unit: string | null }[] {
    return SOIL_VALUE_NAMES.flatMap((name) => {
        const value = analysis[name];
        if (value === null) return [];
        const own = name === 'phosphorus' ? analysis.phosphorusUnit : name === 'potassium' ? analysis.potassiumUnit : null;
        return [{ what: NAMES[name].name, value, unit: own === null ? NAMES[name].unit : SOIL_UNIT_LABELS[own] }];
    });
}

export interface SoilAnalysesAnswer {
    readonly rows: readonly Record<string, unknown>[];
    readonly hasMore: boolean;
    /** The place said names nothing, or several: ask which. */
    readonly unresolved?: readonly Unresolved[];
}

export async function soilAnalysesFor(ctx: RequestContext, place?: string): Promise<SoilAnalysesAnswer> {
    const options = await listParcelPlaceOptions(ctx);
    const found = place === undefined ? null : resolveAgainst(options, { block: place });
    if (found && found.parcels.length === 0) return { rows: [], hasMore: false, unresolved: found.unresolved };
    const analyses = await listSoilAnalyses(ctx, {
        ...(found ? { parcelIds: found.parcels.map((parcel) => parcel.id) } : {}),
        limit: LIMIT,
    });
    // The label of a parcel is one read for all of them.
    const labels = new Map(options.map((o) => [o.id, `${o.locationName} · ${o.displayName?.trim() || o.name}`]));
    return {
        rows: analyses.slice(0, LIMIT).map((analysis) => ({
            parcelId: analysis.parcelId,
            parcel: labels.get(analysis.parcelId) ?? null,
            sampledOn: analysis.sampledOn,
            depthCm: analysis.depthFromCm === null || analysis.depthToCm === null ? null : `${analysis.depthFromCm}–${analysis.depthToCm}`,
            laboratory: analysis.laboratory,
            measured: measured(analysis),
        })),
        hasMore: analyses.length > LIMIT,
    };
}
