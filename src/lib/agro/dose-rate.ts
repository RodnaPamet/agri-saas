/**
 * A dose as it is SAID («200 мл/дка») or stored (`ml-per-dca`), made comparable
 * with another of the same kind. Null for what is not a rate over an area: two
 * things that cannot be compared are not.
 */
const AMOUNT: Readonly<Record<string, { of: 'volume' | 'mass'; base: number }>> = {
    l: { of: 'volume', base: 1000 }, л: { of: 'volume', base: 1000 }, литра: { of: 'volume', base: 1000 }, литър: { of: 'volume', base: 1000 },
    ml: { of: 'volume', base: 1 }, мл: { of: 'volume', base: 1 },
    kg: { of: 'mass', base: 1000 }, кг: { of: 'mass', base: 1000 }, кила: { of: 'mass', base: 1000 }, килограма: { of: 'mass', base: 1000 },
    g: { of: 'mass', base: 1 }, г: { of: 'mass', base: 1 }, гр: { of: 'mass', base: 1 }, грама: { of: 'mass', base: 1 },
};
/** In decares, which is what a Bulgarian dose is per. */
const AREA: Readonly<Record<string, number>> = {
    dca: 1, daa: 1, дка: 1, декар: 1, ha: 10, ха: 10, хектар: 10,
};

export interface DoseRate {
    readonly of: 'volume' | 'mass';
    /** Millilitres or grams a decare. */
    readonly perDecare: number;
}

export function doseRate(value: number, unit: string): DoseRate | null {
    const parts = unit.toLowerCase().replace(/\s|\.$/g, '').split(/\/|-per-|на/);
    const [amount, area] = [AMOUNT[(parts[0] ?? '').replace(/\.$/, '')], AREA[parts[1] ?? '']];
    if (parts.length !== 2 || !amount || !area || !(value > 0)) return null;
    return { of: amount.of, perDecare: (value * amount.base) / area };
}

/** Over this many times more, or less, a dose is asked about and not prepared. */
export const FAR_FROM_USUAL = 4;

/** Null when the two are of different kinds. */
export function isFarFrom(said: DoseRate, usual: DoseRate): boolean | null {
    if (said.of !== usual.of) return null;
    const times = said.perDecare / usual.perDecare;
    return times >= FAR_FROM_USUAL || times <= 1 / FAR_FROM_USUAL;
}

/** How the units a dose is chosen in are written (`scripts/import-units.ts`). */
export const RATE_UNIT_SYMBOLS: Readonly<Record<string, string>> = {
    'l-per-ha': 'л/ха', 'ml-per-ha': 'мл/ха', 'kg-per-ha': 'кг/ха', 'g-per-ha': 'г/ха',
    'l-per-dca': 'л/дка', 'ml-per-dca': 'мл/дка', 'kg-per-dca': 'кг/дка', 'g-per-dca': 'г/дка',
};
