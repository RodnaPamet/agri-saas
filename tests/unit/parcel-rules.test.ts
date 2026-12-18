/**
 * Which land rules apply to a parcel (#3521): zone × slope × water.
 */
import { parcelRules, type ParcelRulesInput } from '@/lib/regulatory/parcel-rules';
import { pctToDeg } from '@/lib/regulatory/bg-land-rules';

const strips = [
    { metres: 5, areaHa: 0.04 },
    { metres: 10, areaHa: 0.16 },
    { metres: 50, areaHa: 1.04 },
];

function input(over: {
    zone?: Partial<ParcelRulesInput['zone']>;
    slopePct?: number | null;
    lowConfidence?: boolean;
    water?: Partial<ParcelRulesInput['water']>;
} = {}): ParcelRulesInput {
    const pct = over.slopePct === undefined ? 3 : over.slopePct;
    return {
        zone: { status: 'outside', declaredInZone: null, ...over.zone },
        slope: pct === null
            ? { status: 'unknown', medianDeg: null, medianPct: null, lowConfidence: false }
            : { status: 'measured', medianDeg: pctToDeg(pct), medianPct: pct, lowConfidence: over.lowConfidence ?? false },
        water: { status: 'measured', nearestM: 3, strips, ...over.water },
    };
}

describe('the water strip', () => {
    it('ДЗЕС 4 outside a zone: 5 m flat, 10 m to 10%, 50 m over', () => {
        expect(parcelRules(input({ slopePct: 3 })).waterStrip).toMatchObject({ applies: 'yes', metres: 5, areaHa: 0.04, setBy: ['dzes4'] });
        expect(parcelRules(input({ slopePct: 8 })).waterStrip).toMatchObject({ metres: 10, areaHa: 0.16 });
        expect(parcelRules(input({ slopePct: 12 })).waterStrip).toMatchObject({ metres: 50, areaHa: 1.04 });
    });

    it('in a zone the programme widens it: 8% is 4.6°, so 10 m from both', () => {
        const r = parcelRules(input({ zone: { status: 'inside' }, slopePct: 8 }));
        expect(r.waterStrip).toMatchObject({ metres: 10 });
        expect(r.waterStrip.setBy.sort()).toEqual(['dzes4', 'nvz']);
    });

    it('no water within 50 m is no strip, whatever is unknown', () => {
        const r = parcelRules(input({ slopePct: null, zone: { status: 'unknown' }, water: { nearestM: null } }));
        expect(r.waterStrip).toMatchObject({ applies: 'no', metres: null });
    });

    it('an unknown slope leaves the strip unknown — never a guessed width', () => {
        expect(parcelRules(input({ slopePct: null })).waterStrip).toMatchObject({ applies: 'unknown', metres: null, pending: ['slope'] });
    });

    it('unknown water is unknown', () => {
        expect(parcelRules(input({ water: { status: 'unknown', nearestM: null } })).waterStrip.pending).toEqual(['water']);
    });

    it('an unknown zone takes the cautious side and says it assumed so', () => {
        // Without liquid manure the programme never gives a WIDER strip than
        // ДЗЕС 4 at the same slope (3° is already 5.2%, 6° already 10.5%), so
        // assuming a zone changes which order is cited, not the width. At
        // 6.5° (11.4%) both say 50 m.
        const r = parcelRules(input({ zone: { status: 'unknown' }, slopePct: degPct(6.5) }));
        expect(r.waterStrip).toMatchObject({ applies: 'yes', metres: 50, assumedInZone: true });
        expect(r.waterStrip.setBy.sort()).toEqual(['dzes4', 'nvz']);
    });

    it("the farmer's statement stands in for the map", () => {
        const r = parcelRules(input({ zone: { status: 'unknown', declaredInZone: true } }));
        expect(r.zoneBasis).toBe('statement');
        expect(r.waterStrip.assumedInZone).toBe(false);
        expect(r.inZone).toBe('yes');
    });

    it('a low-confidence slope is carried through', () => {
        expect(parcelRules(input({ lowConfidence: true })).waterStrip.lowConfidenceSlope).toBe(true);
    });
});

describe('ДЗЕС 5 and the nitrate programme', () => {
    it('ДЗЕС 5 above 10% only', () => {
        expect(parcelRules(input({ slopePct: 10 })).slopeTillage.applies).toBe('no');
        expect(parcelRules(input({ slopePct: 10.5 })).slopeTillage.applies).toBe('yes');
        expect(parcelRules(input({ slopePct: null })).slopeTillage.applies).toBe('unknown');
    });

    it('the programme applies only in a zone', () => {
        const out = parcelRules(input({ slopePct: 30 }));
        expect(out.nitrogenSlope).toEqual({ applies: 'no', rule: null });
        expect(out.nitrogenCeiling.applies).toBe('no');
    });

    it('over 12° in a zone is the specialist scheme, not a ban', () => {
        const r = parcelRules(input({ zone: { status: 'inside' }, slopePct: degPct(13) }));
        expect(r.nitrogenSlope).toEqual({ applies: 'yes', rule: 'specialist-scheme' });
        expect(r.nitrogenCeiling).toEqual({ applies: 'yes', kgPerDecare: 17 });
    });

    it('a partial parcel counts as in a zone, on the map', () => {
        const r = parcelRules(input({ zone: { status: 'partial' }, slopePct: degPct(4) }));
        expect(r).toMatchObject({ inZone: 'yes', zoneBasis: 'map-partial', nitrogenSlope: { rule: 'anti-erosion' } });
    });

    it('an unknown zone leaves the programme unknown, never "does not apply"', () => {
        const r = parcelRules(input({ zone: { status: 'unknown' } }));
        expect(r.nitrogenSlope.applies).toBe('unknown');
        expect(r.nitrogenCeiling.applies).toBe('unknown');
    });
});

function degPct(deg: number): number {
    return Math.tan((deg * Math.PI) / 180) * 100;
}
