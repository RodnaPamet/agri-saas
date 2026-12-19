/**
 * Which land rules apply to a parcel (#3521): zone × slope × water.
 */
import { nvzHalfForBox, parcelRules, type ParcelRulesInput } from '@/lib/regulatory/parcel-rules';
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
    half?: ParcelRulesInput['half'];
} = {}): ParcelRulesInput {
    const pct = over.slopePct === undefined ? 3 : over.slopePct;
    return {
        zone: { status: 'outside', declaredInZone: null, ...over.zone },
        slope: pct === null
            ? { status: 'unknown', medianDeg: null, medianPct: null, lowConfidence: false }
            : { status: 'measured', medianDeg: pctToDeg(pct), medianPct: pct, lowConfidence: over.lowConfidence ?? false },
        water: { status: 'measured', nearestM: 3, strips, ...over.water },
        half: over.half === undefined ? 'south' : over.half,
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

describe('the liquid fraction of manure — a condition, not a guess (#3548)', () => {
    it('on flat ground it is the wider strip, offered beside the general one', () => {
        const w = parcelRules(input({ slopePct: 3 })).waterStrip;
        expect(w).toMatchObject({ metres: 5, areaHa: 0.04, liquidFraction: { metres: 10, areaHa: 0.16 } });
    });

    it('in a zone on flat ground, too (programme I.13)', () => {
        const w = parcelRules(input({ zone: { status: 'inside' }, slopePct: degPct(2) })).waterStrip;
        expect(w).toMatchObject({ metres: 5, liquidFraction: { metres: 10 } });
    });

    it('on a slope the strip is already as wide: no extra line', () => {
        expect(parcelRules(input({ slopePct: 8 })).waterStrip.liquidFraction).toBeNull();
        expect(parcelRules(input({ slopePct: 12 })).waterStrip.liquidFraction).toBeNull();
    });

    it('no strip, or an unknown one, carries no liquid width', () => {
        expect(parcelRules(input({ water: { nearestM: null } })).waterStrip.liquidFraction).toBeNull();
        expect(parcelRules(input({ slopePct: null })).waterStrip.liquidFraction).toBeNull();
    });
});

describe('the winter nitrogen ban (#3547)', () => {
    it('in a zone: the half\'s dates, and the three exceptions with them', () => {
        const ban = parcelRules(input({ zone: { status: 'inside' }, half: 'north' })).nitrogenWinterBan;
        expect(ban).toMatchObject({
            applies: 'yes',
            half: 'north',
            south: { from: '11-01', to: '02-20' },
            north: { from: '11-01', to: '02-25' },
        });
        expect(ban.exceptions).toEqual([
            { id: 'autumn-crops', from: '11-01', to: '02-05' },
            { id: 'bare-for-sowing', from: '11-01', to: '02-25' },
            { id: 'new-orchards', from: '11-15', to: '02-25' },
        ]);
    });

    it('an unknown half still applies — both dates are given', () => {
        expect(parcelRules(input({ zone: { status: 'inside' }, half: null })).nitrogenWinterBan).toMatchObject({ applies: 'yes', half: null });
    });

    it('outside a zone it does not apply; with the zone unknown it is unknown', () => {
        expect(parcelRules(input()).nitrogenWinterBan).toMatchObject({ applies: 'no', half: null });
        expect(parcelRules(input({ zone: { status: 'unknown' } })).nitrogenWinterBan.applies).toBe('unknown');
    });
});

describe('which half of the country a parcel is in', () => {
    const box = (lon: number, lat: number, d = 0.01) => ({ west: lon, south: lat, east: lon + d, north: lat + d });

    it('Plovdiv is south, Pleven north', () => {
        expect(nvzHalfForBox(box(24.75, 42.15))).toBe('south');
        expect(nvzHalfForBox(box(24.6, 43.4))).toBe('north');
    });

    it('София-град is south — one of the six provinces the 2025 amendment added', () => {
        expect(nvzHalfForBox(box(23.32, 42.69))).toBe('south');
    });

    it('a box across the line between the halves is not guessed', () => {
        expect(nvzHalfForBox({ west: 25.0, south: 42.4, east: 25.01, north: 43.3 })).toBeNull();
    });

    it('no outline, or a box outside Bulgaria, is null', () => {
        expect(nvzHalfForBox(null)).toBeNull();
        expect(nvzHalfForBox(box(2.35, 48.85))).toBeNull();
    });
});

function degPct(deg: number): number {
    return Math.tan((deg * Math.PI) / 180) * 100;
}

describe('РД 09-792/2025: the grassed 5 m and the split nitrogen (#3625)', () => {
    it('of a 50 m strip only the first 5 m are grass; narrower strips are not split', () => {
        expect(parcelRules(input({ slopePct: 12 })).waterStrip).toMatchObject({ metres: 50, grassedMetres: 5 });
        expect(parcelRules(input({ slopePct: 8 })).waterStrip).toMatchObject({ metres: 10, grassedMetres: null });
        expect(parcelRules(input({ slopePct: 12, water: { nearestM: null } })).waterStrip.grassedMetres).toBeNull();
    });

    it('nitrogen is split over 10% inside a zone, not at 10% or outside', () => {
        const over = parcelRules(input({ zone: { status: 'inside' }, slopePct: 12 })).nitrogenSplit;
        expect(over).toEqual({ applies: 'yes', maxKgPerDecare: 8, preSowingShare: 1 / 3 });
        expect(parcelRules(input({ zone: { status: 'inside' }, slopePct: 10 })).nitrogenSplit.applies).toBe('no');
        expect(parcelRules(input({ zone: { status: 'outside' }, slopePct: 12 })).nitrogenSplit.applies).toBe('no');
        expect(parcelRules(input({ zone: { status: 'unknown' }, slopePct: 12 })).nitrogenSplit.applies).toBe('unknown');
        expect(parcelRules(input({ zone: { status: 'inside' }, slopePct: null })).nitrogenSplit.applies).toBe('unknown');
    });
});
