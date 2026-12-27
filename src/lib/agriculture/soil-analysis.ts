/**
 * What a laboratory's soil report says, as Agrent keeps it (#4012). Client-safe:
 * the forms and the server read the same bounds and units.
 *
 * A figure is kept with the unit it was given in, never converted. The
 * laboratories in Bulgaria report phosphorus and potassium as oxides per 100 g,
 * as oxides per kilogram, or as the elements, and by different extractions; a
 * number moved from one to another would look exact and be wrong.
 */

/** «P₂O₅, mg/100 g», «P₂O₅, mg/kg», «P, mg/kg». */
export const PHOSPHORUS_UNITS = ['P2O5_MG_100G', 'P2O5_MG_KG', 'P_MG_KG'] as const;
export type PhosphorusUnit = (typeof PHOSPHORUS_UNITS)[number];
export const POTASSIUM_UNITS = ['K2O_MG_100G', 'K2O_MG_KG', 'K_MG_KG'] as const;
export type PotassiumUnit = (typeof POTASSIUM_UNITS)[number];

/** As it is printed: chemistry is written the same in every language. */
export const SOIL_UNIT_LABELS: Readonly<Record<PhosphorusUnit | PotassiumUnit, string>> = {
    P2O5_MG_100G: 'P₂O₅, mg/100 g',
    P2O5_MG_KG: 'P₂O₅, mg/kg',
    P_MG_KG: 'P, mg/kg',
    K2O_MG_100G: 'K₂O, mg/100 g',
    K2O_MG_KG: 'K₂O, mg/kg',
    K_MG_KG: 'K, mg/kg',
};

/**
 * The figures, with what cannot be a measurement of a field. `decimals` is what
 * the column holds. Nitrogen that plants can take is in mg/kg (the same number
 * as mg/1000 g), the total in per cent.
 */
export const SOIL_VALUES = {
    phWater: { min: 2, max: 12, decimals: 2 },
    phKcl: { min: 2, max: 12, decimals: 2 },
    humusPct: { min: 0, max: 100, decimals: 2 },
    mineralNitrogen: { min: 0, max: 5000, decimals: 2 },
    totalNitrogenPct: { min: 0, max: 10, decimals: 3 },
    phosphorus: { min: 0, max: 20000, decimals: 2 },
    potassium: { min: 0, max: 20000, decimals: 2 },
} as const;
export type SoilValueName = keyof typeof SOIL_VALUES;
export const SOIL_VALUE_NAMES = Object.keys(SOIL_VALUES) as SoilValueName[];

export const SOIL_MAX_DEPTH_CM = 300;
export const SOIL_LABORATORY_LENGTH = 120;

export interface SoilAnalysis {
    id: string;
    /** The day the sample was taken, `YYYY-MM-DD`. */
    sampledOn: string;
    laboratory: string | null;
    depthFromCm: number | null;
    depthToCm: number | null;
    phWater: number | null;
    phKcl: number | null;
    humusPct: number | null;
    mineralNitrogen: number | null;
    totalNitrogenPct: number | null;
    phosphorus: number | null;
    phosphorusUnit: PhosphorusUnit | null;
    potassium: number | null;
    potassiumUnit: PotassiumUnit | null;
    notes: string | null;
}
