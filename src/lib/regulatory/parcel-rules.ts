/**
 * Which land rules apply to ONE parcel (roadmap step 4, #3521) — the place the
 * three measured answers meet: is it in a nitrate vulnerable zone, how steep
 * is it, and what water is near it.
 *
 * Pure: the numbers come from `bg-land-rules.ts` (read from the orders) and
 * the inputs from the three per-parcel reads; nothing here measures anything.
 *
 * Three rules about honesty, each a choice:
 *
 *   - A rule whose input is unknown is `unknown`, never "does not apply".
 *   - When only the ZONE is unknown, the strip width is worked out as if the
 *     parcel were in a zone and says it assumed so (`assumedInZone`). The
 *     owner's standing preference is the cautious side (2026-12-18): a strip
 *     a few metres too wide costs headland, one too narrow costs a penalty.
 *   - The slope used is the parcel's MEDIAN. ДЗЕС and the programme both
 *     speak of "a parcel's" slope without saying how a varied parcel is
 *     summarised; the median is what most of the field is. A low-confidence
 *     slope (a few pixels) is carried through so a client can say so.
 *
 * Not covered yet: the winter nitrogen ban needs the parcel's PROVINCE, which
 * the parcel does not carry (`nvzWinterBanFor` takes a region code), and the
 * liquid-manure widths need to know the farmer uses it. Both are follow-ups.
 */
import {
    DZES5_SLOPE_PCT,
    NVZ_N_CEILING_KG_PER_DECARE,
    RULES_AS_OF,
    nitrogenSlopeRule,
    waterBuffer,
    type NitrogenSlopeRule,
} from './bg-land-rules';

export interface ParcelRulesInput {
    zone: {
        status: 'inside' | 'outside' | 'partial' | 'unknown';
        /** The farmer's own statement, used only when the map cannot answer. */
        declaredInZone: boolean | null;
    };
    slope: {
        status: 'measured' | 'unknown';
        medianDeg: number | null;
        medianPct: number | null;
        lowConfidence: boolean;
    };
    water: {
        status: 'measured' | 'unknown';
        /** Metres to the nearest counted water within 50 m; null when none. */
        nearestM: number | null;
        strips: ReadonlyArray<{ metres: number; areaHa: number }>;
    };
}

/** Whether the parcel counts as in a zone, and on what basis. */
export type ZoneBasis = 'map' | 'map-partial' | 'statement' | 'unknown';

export type Applies = 'yes' | 'no' | 'unknown';

export interface ParcelRules {
    inZone: Applies;
    zoneBasis: ZoneBasis;
    /** The no-fertiliser strip along water. */
    waterStrip: {
        applies: Applies;
        /** The width that applies, metres; null unless `applies` is yes. */
        metres: number | null;
        /** Parcel area inside that width, ha. */
        areaHa: number | null;
        /** ДЗЕС 4 also bans plant protection products in its own width. */
        noSprayMetres: number | null;
        /** Which order set the width: the wider of the two wins. */
        setBy: Array<'dzes4' | 'nvz'>;
        /** The zone was unknown and the width assumes the parcel is in one. */
        assumedInZone: boolean;
        /** Why it is unknown, when it is. */
        pending: Array<'water' | 'slope'>;
        lowConfidenceSlope: boolean;
    };
    /** ДЗЕС 5: over 10%, tillage across the slope, on the contour or without inversion. */
    slopeTillage: { applies: Applies; lowConfidenceSlope: boolean };
    /** The nitrate programme's slope measures, inside a zone only. */
    nitrogenSlope: { applies: Applies; rule: NitrogenSlopeRule | null };
    /** The programme's annual nitrogen ceiling, inside a zone only. */
    nitrogenCeiling: { applies: Applies; kgPerDecare: number };
    rulesAsOf: string;
}

function zoneOf(z: ParcelRulesInput['zone']): { inZone: Applies; basis: ZoneBasis } {
    if (z.status === 'inside') return { inZone: 'yes', basis: 'map' };
    if (z.status === 'partial') return { inZone: 'yes', basis: 'map-partial' };
    if (z.status === 'outside') return { inZone: 'no', basis: 'map' };
    if (z.declaredInZone !== null) return { inZone: z.declaredInZone ? 'yes' : 'no', basis: 'statement' };
    return { inZone: 'unknown', basis: 'unknown' };
}

export function parcelRules(input: ParcelRulesInput): ParcelRules {
    const { inZone, basis } = zoneOf(input.zone);
    const slopeKnown =
        input.slope.status === 'measured' && input.slope.medianDeg !== null && input.slope.medianPct !== null;
    const lowConfidenceSlope = slopeKnown && input.slope.lowConfidence;

    // ── The strip ──
    const pending: Array<'water' | 'slope'> = [];
    if (input.water.status !== 'measured') pending.push('water');
    if (!slopeKnown) pending.push('slope');
    const noWaterNear = input.water.status === 'measured' && input.water.nearestM === null;

    let waterStrip: ParcelRules['waterStrip'];
    if (noWaterNear) {
        // No counted water within 50 m: no strip, whatever the slope.
        waterStrip = {
            applies: 'no', metres: null, areaHa: null, noSprayMetres: null, setBy: [],
            assumedInZone: false, pending: [], lowConfidenceSlope: false,
        };
    } else if (pending.length > 0) {
        waterStrip = {
            applies: 'unknown', metres: null, areaHa: null, noSprayMetres: null, setBy: [],
            assumedInZone: false, pending, lowConfidenceSlope: false,
        };
    } else {
        const assumedInZone = inZone === 'unknown';
        const b = waterBuffer({
            slopePct: input.slope.medianPct!,
            slopeDeg: input.slope.medianDeg!,
            inNvz: inZone === 'yes' || assumedInZone,
        });
        const strip = input.water.strips.find((s) => s.metres === b.metres);
        const widest = Math.max(0, ...b.because.map((x) => x.metres));
        waterStrip = {
            applies: 'yes',
            metres: b.metres,
            areaHa: strip ? strip.areaHa : null,
            noSprayMetres: b.noSprayMetres || null,
            setBy: b.because.filter((x) => x.metres === widest).map((x) => x.rule),
            assumedInZone,
            pending: [],
            lowConfidenceSlope,
        };
    }

    // ── ДЗЕС 5 ──
    const slopeTillage: ParcelRules['slopeTillage'] = slopeKnown
        ? { applies: input.slope.medianPct! > DZES5_SLOPE_PCT ? 'yes' : 'no', lowConfidenceSlope }
        : { applies: 'unknown', lowConfidenceSlope: false };

    // ── Nitrate programme, zone only ──
    let nitrogenSlope: ParcelRules['nitrogenSlope'];
    if (inZone === 'no') nitrogenSlope = { applies: 'no', rule: null };
    else if (inZone === 'unknown' || !slopeKnown) nitrogenSlope = { applies: 'unknown', rule: null };
    else {
        const rule = nitrogenSlopeRule(input.slope.medianDeg!, true);
        nitrogenSlope = { applies: rule === 'standard' ? 'no' : 'yes', rule };
    }

    return {
        inZone,
        zoneBasis: basis,
        waterStrip,
        slopeTillage,
        nitrogenSlope,
        nitrogenCeiling: { applies: inZone, kgPerDecare: NVZ_N_CEILING_KG_PER_DECARE },
        rulesAsOf: RULES_AS_OF,
    };
}
