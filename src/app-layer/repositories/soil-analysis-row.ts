/** A stored soil analysis as it is answered: shared by the history and the writes. */
import type { Prisma } from '@prisma/client';

import { PHOSPHORUS_UNITS, POTASSIUM_UNITS, SOIL_VALUE_NAMES, type SoilAnalysis } from '@/lib/agriculture/soil-analysis';

export const SOIL_ANALYSIS_SELECT = {
    id: true, sampledOn: true, laboratory: true, depthFromCm: true, depthToCm: true,
    phWater: true, phKcl: true, humusPct: true, mineralNitrogen: true, totalNitrogenPct: true,
    phosphorus: true, phosphorusUnit: true, potassium: true, potassiumUnit: true, notes: true,
} as const satisfies Prisma.ParcelSoilAnalysisSelect;
type Row = Prisma.ParcelSoilAnalysisGetPayload<{ select: typeof SOIL_ANALYSIS_SELECT }>;

const known = <T extends string>(values: readonly T[], said: string | null): T | null =>
    values.find((value) => value === said) ?? null;

export function toSoilAnalysis(row: Row): SoilAnalysis {
    const figures = Object.fromEntries(
        SOIL_VALUE_NAMES.map((name) => [name, row[name] === null ? null : Number(row[name])]),
    ) as Pick<SoilAnalysis, (typeof SOIL_VALUE_NAMES)[number]>;
    return {
        id: row.id,
        sampledOn: row.sampledOn.toISOString().slice(0, 10),
        laboratory: row.laboratory,
        depthFromCm: row.depthFromCm,
        depthToCm: row.depthToCm,
        ...figures,
        phosphorusUnit: known(PHOSPHORUS_UNITS, row.phosphorusUnit),
        potassiumUnit: known(POTASSIUM_UNITS, row.potassiumUnit),
        notes: row.notes,
    };
}
