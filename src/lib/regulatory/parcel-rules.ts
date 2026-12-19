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
 * Two rules that depend on what the farmer DOES rather than on the land are
 * given as conditions, not guessed (owner rulings 2026-12-18):
 *
 *   - The liquid fraction of manure widens the strip on flat ground from 5 m
 *     to 10 m (ДЗЕС 4 and programme I.13). Nothing records whether a farm
 *     uses it, so the strip is the general width and `liquidFraction` carries
 *     the wider one as an "if you…" line (#3548).
 *   - The winter nitrogen ban (programme I.1) has the half-of-the-country
 *     dates plus three exceptions keyed on what is on the field — autumn-sown
 *     annuals, bare land being prepared for sowing, new orchards. Parcels
 *     record no sowing dates, so the half's dates are the rule and the three
 *     exceptions travel with it (#3547).
 */
import {
    DZES5_SLOPE_PCT,
    NVZ_N_CEILING_KG_PER_DECARE,
    NVZ_WINTER_BANS,
    RULES_AS_OF,
    nitrogenSlopeRule,
    nitrogenSplitApplies,
    NITROGEN_SPLIT,
    nvzWinterBanFor,
    waterBuffer,
    type NitrogenSlopeRule,
} from './bg-land-rules';
import { oblastForPoint } from '@/lib/geo/agro-region';

/** Which half of the country the programme's winter ban treats a parcel as in. */
export type NvzHalf = 'south' | 'north';

/**
 * The half for a parcel's bounding box: its centre and four corners each looked
 * up in the oblast outlines and put through the PROGRAMME's province lists —
 * not `agroRegionForOblast`, which is the agronomic calendar's own ruling and
 * draws the line elsewhere. All points that land in an oblast must agree;
 * a parcel across the line between the halves, or outside every outline, is
 * `null`, and the card then gives both dates rather than picking one.
 */
export function nvzHalfForBox(box: { west: number; south: number; east: number; north: number } | null): NvzHalf | null {
    if (!box) return null;
    const points: Array<[number, number]> = [
        [(box.west + box.east) / 2, (box.south + box.north) / 2],
        [box.west, box.south],
        [box.west, box.north],
        [box.east, box.south],
        [box.east, box.north],
    ];
    const halves = new Set<NvzHalf>();
    for (const [lon, lat] of points) {
        const oblast = oblastForPoint(lon, lat);
        if (!oblast) continue;
        const ban = nvzWinterBanFor(oblast);
        if (ban?.id === 'south' || ban?.id === 'north') halves.add(ban.id);
    }
    return halves.size === 1 ? [...halves][0]! : null;
}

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
    /** From `nvzHalfForBox`; null when the outline is missing or straddles the line. */
    half: NvzHalf | null;
}

export interface DayMonthSpan {
    /** MM-DD, inclusive; the span crosses the new year. */
    from: string;
    to: string;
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
        /**
         * Of a 50 m strip, the part that must be grassed (5 m); the rest may be
         * worked and sown, not fertilised or treated (РД 09-792/2025). Null
         * otherwise.
         */
        grassedMetres: number | null;
        /** Which order set the width: the wider of the two wins. */
        setBy: Array<'dzes4' | 'nvz'>;
        /** The zone was unknown and the width assumes the parcel is in one. */
        assumedInZone: boolean;
        /** Why it is unknown, when it is. */
        pending: Array<'water' | 'slope'>;
        lowConfidenceSlope: boolean;
        /**
         * The wider strip owed when fertilising with the liquid fraction of
         * manure — flat ground only. Null when it would be no wider. ДЗЕС 4's
         * spray ban covers the same width.
         */
        liquidFraction: { metres: number; areaHa: number | null } | null;
    };
    /** ДЗЕС 5: over 10%, tillage across the slope, on the contour or without inversion. */
    slopeTillage: { applies: Applies; lowConfidenceSlope: boolean };
    /** The nitrate programme's slope measures, inside a zone only. */
    nitrogenSlope: { applies: Applies; rule: NitrogenSlopeRule | null };
    /** The programme's annual nitrogen ceiling, inside a zone only. */
    nitrogenCeiling: { applies: Applies; kgPerDecare: number };
    /**
     * ЗИУ 2.12 (РД 09-792/2025): over 10% inside a zone, mineral nitrogen above
     * `maxKgPerDecare` is split — up to `preSowingShare` before sowing, no part
     * above `maxKgPerDecare`.
     */
    nitrogenSplit: { applies: Applies; maxKgPerDecare: number; preSowingShare: number };
    /**
     * The programme's winter ban on nitrogen (I.1), zone only. `half` null with
     * `applies` yes means the half is not known: both halves' dates are given.
     */
    nitrogenWinterBan: {
        applies: Applies;
        half: NvzHalf | null;
        south: DayMonthSpan;
        north: DayMonthSpan;
        /** I.1.3–1.5: autumn-sown annuals, bare land for sowing, new orchards. */
        exceptions: Array<DayMonthSpan & { id: 'autumn-crops' | 'bare-for-sowing' | 'new-orchards' }>;
    };
    rulesAsOf: string;
}

function span(id: (typeof NVZ_WINTER_BANS)[number]['id']): DayMonthSpan {
    const b = NVZ_WINTER_BANS.find((x) => x.id === id)!;
    return { from: b.from, to: b.to };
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
            applies: 'no', metres: null, areaHa: null, noSprayMetres: null, grassedMetres: null, setBy: [],
            assumedInZone: false, pending: [], lowConfidenceSlope: false, liquidFraction: null,
        };
    } else if (pending.length > 0) {
        waterStrip = {
            applies: 'unknown', metres: null, areaHa: null, noSprayMetres: null, grassedMetres: null, setBy: [],
            assumedInZone: false, pending, lowConfidenceSlope: false, liquidFraction: null,
        };
    } else {
        const assumedInZone = inZone === 'unknown';
        const bufferInput = {
            slopePct: input.slope.medianPct!,
            slopeDeg: input.slope.medianDeg!,
            inNvz: inZone === 'yes' || assumedInZone,
        };
        const b = waterBuffer(bufferInput);
        const liquid = waterBuffer({ ...bufferInput, liquidFraction: true });
        const strip = input.water.strips.find((s) => s.metres === b.metres);
        const liquidStrip = input.water.strips.find((s) => s.metres === liquid.metres);
        const widest = Math.max(0, ...b.because.map((x) => x.metres));
        waterStrip = {
            applies: 'yes',
            metres: b.metres,
            areaHa: strip ? strip.areaHa : null,
            noSprayMetres: b.noSprayMetres || null,
            grassedMetres: b.grassedMetres,
            setBy: b.because.filter((x) => x.metres === widest).map((x) => x.rule),
            assumedInZone,
            pending: [],
            lowConfidenceSlope,
            liquidFraction:
                liquid.metres > b.metres ? { metres: liquid.metres, areaHa: liquidStrip ? liquidStrip.areaHa : null } : null,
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
        nitrogenSplit: {
            applies:
                inZone === 'no' ? 'no'
                : inZone === 'unknown' || !slopeKnown ? 'unknown'
                : nitrogenSplitApplies(input.slope.medianPct!, true) ? 'yes' : 'no',
            maxKgPerDecare: NITROGEN_SPLIT.maxKgPerDecare,
            preSowingShare: NITROGEN_SPLIT.preSowingShare,
        },
        nitrogenWinterBan: {
            applies: inZone,
            half: inZone === 'no' ? null : input.half,
            south: span('south'),
            north: span('north'),
            exceptions: (['autumn-crops', 'bare-for-sowing', 'new-orchards'] as const).map((id) => ({ id, ...span(id) })),
        },
        rulesAsOf: RULES_AS_OF,
    };
}
