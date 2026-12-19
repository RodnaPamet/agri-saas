/**
 * The land rules read from the orders (#3522). Each case names the clause it
 * pins, so a failure says which rule moved rather than which number.
 */
import { BULGARIA_REGIONS } from '@/lib/geo/bulgaria-regions';
import {
    DZES6,
    DZES8_FEATURES,
    DZES_EXEMPTIONS,
    ECO_INFRASTRUCTURE,
    NITROGEN_SPLIT,
    SPRAY_MIXING_MIN_DISTANCE_M,
    LEGAL_SOURCES,
    NVZ_NORTH_PROVINCES,
    NVZ_N_CEILING_KG_PER_DECARE,
    NVZ_SOUTH_PROVINCES,
    NVZ_WINTER_BANS,
    RULES_AS_OF,
    degToPct,
    nitrogenSlopeRule,
    nvzWinterBanFor,
    pctToDeg,
    slopeBand,
    waterBuffer,
} from '@/lib/regulatory/bg-land-rules';

const flat = { slopePct: 2, slopeDeg: pctToDeg(2) };
const gentle = { slopePct: 7, slopeDeg: pctToDeg(7) }; // 4.0°
const steep = { slopePct: 15, slopeDeg: pctToDeg(15) }; // 8.5°

describe('units', () => {
    it('keeps percent and degrees apart — 10% is not 6°', () => {
        expect(pctToDeg(10)).toBeCloseTo(5.71, 2);
        expect(degToPct(6)).toBeCloseTo(10.51, 2);
        expect(pctToDeg(degToPct(12))).toBeCloseTo(12, 10);
    });
});

describe('slope bands (nitrate programme, degrees)', () => {
    it('puts a boundary value in the stricter band', () => {
        expect(slopeBand(2.99)).toBe('under3');
        expect(slopeBand(3)).toBe('from3to6');
        expect(slopeBand(6)).toBe('from6to12');
        expect(slopeBand(12)).toBe('from6to12');
        expect(slopeBand(12.01)).toBe('over12');
    });
});

describe('waterBuffer', () => {
    it('ДЗЕС 4 outside a nitrate zone: 5 m flat, 10 m to 10%, 50 m from 10%', () => {
        expect(waterBuffer({ ...flat, inNvz: false }).metres).toBe(5);
        expect(waterBuffer({ ...gentle, inNvz: false }).metres).toBe(10);
        expect(waterBuffer({ ...steep, inNvz: false }).metres).toBe(50);
        expect(waterBuffer({ slopePct: 10, slopeDeg: pctToDeg(10), inNvz: false }).metres).toBe(50);
    });

    it('ДЗЕС 4: the liquid fraction on flat ground widens the strip to 10 m', () => {
        expect(waterBuffer({ ...flat, inNvz: false, liquidFraction: true }).metres).toBe(10);
    });

    it('takes the WIDER of ДЗЕС 4 and the programme, and names both', () => {
        // 8% ≈ 4.6°: ДЗЕС 4 says 10 m, the programme's slope rule 10 m.
        const mid = waterBuffer({ slopePct: 8, slopeDeg: pctToDeg(8), inNvz: true });
        expect(mid.metres).toBe(10);
        expect(mid.because.map((b) => b.rule).sort()).toEqual(['dzes4', 'nvz']);
        // 10.3% ≈ 5.9°: ДЗЕС 4 already 50 m, the programme still 10 m.
        expect(waterBuffer({ slopePct: 10.3, slopeDeg: pctToDeg(10.3), inNvz: true }).metres).toBe(50);
    });

    it('the programme alone reaches 50 m over 6° — an organic farm in a zone', () => {
        // РД 09-566/2026 deems organic farms compliant with ДЗЕС 4, but the
        // nitrate programme still binds them.
        const r = waterBuffer({ ...steep, inNvz: true, organicFarm: true });
        expect(r.metres).toBe(50);
        expect(r.because).toEqual([{ rule: 'nvz', metres: 50, source: 'nvz-programme-2024' }]);
        expect(r.noSprayMetres).toBe(0);
    });

    it('an organic farm outside a zone owes no strip under these rules', () => {
        expect(waterBuffer({ ...steep, inNvz: false, organicFarm: true }).metres).toBe(0);
    });

    it('the no-spray strip is ДЗЕС 4 only — the programme governs fertiliser', () => {
        const r = waterBuffer({ ...flat, inNvz: true, liquidFraction: true });
        expect(r.metres).toBe(10);
        expect(r.noSprayMetres).toBe(10);
    });
});

describe('nitrogenSlopeRule', () => {
    it('over 12° is a SCHEME requirement, not a ban', () => {
        expect(nitrogenSlopeRule(13, true)).toBe('specialist-scheme');
    });

    it('follows the bands inside a zone and is standard outside one', () => {
        expect(nitrogenSlopeRule(2, true)).toBe('standard');
        expect(nitrogenSlopeRule(4, true)).toBe('anti-erosion');
        expect(nitrogenSlopeRule(8, true)).toBe('anti-erosion-subsurface');
        expect(nitrogenSlopeRule(20, false)).toBe('standard');
    });
});

describe('the numbers the orders state', () => {
    it('nitrate zone: winter bans, provinces and the annual ceiling', () => {
        const ban = (id: string) => NVZ_WINTER_BANS.find((b) => b.id === id);
        expect(ban('south')).toMatchObject({ from: '11-01', to: '02-20' });
        expect(ban('north')).toMatchObject({ from: '11-01', to: '02-25' });
        expect(ban('autumn-crops')).toMatchObject({ to: '02-05' });
        expect(ban('new-orchards')).toMatchObject({ from: '11-15' });
        expect(NVZ_N_CEILING_KG_PER_DECARE).toBe(17);
        const both = NVZ_SOUTH_PROVINCES.filter((p) => (NVZ_NORTH_PROVINCES as readonly string[]).includes(p));
        expect(both).toEqual([]);
    });

    it('the 2025 amendment: every province falls in exactly one half', () => {
        const all = BULGARIA_REGIONS.map((r) => r.code).sort();
        expect([...NVZ_SOUTH_PROVINCES, ...NVZ_NORTH_PROVINCES].sort()).toEqual(all);
        // The six РД 09-564/РД-266 added to the south.
        for (const code of ['BG-09', 'BG-10', 'BG-14', 'BG-21', 'BG-22', 'BG-23']) {
            expect(nvzWinterBanFor(code)).toMatchObject({ id: 'south', to: '02-20' });
        }
        expect(nvzWinterBanFor('BG-03')).toMatchObject({ id: 'north', to: '02-25' });
        expect(nvzWinterBanFor('BG-99')).toBeNull();
    });

    it('ДЗЕС 6 is one period since 2024, with no slope split', () => {
        expect(DZES6).toMatchObject({ from: '06-01', to: '09-30', arableShare: 0.8, source: 'dzes-2024' });
    });

    it('ДЗЕС 8 states no minimum for a tree group', () => {
        expect(DZES8_FEATURES.treeGroupMinM2).toBeNull();
        expect(DZES8_FEATURES.treeGroupMaxHa).toBe(0.3);
        expect(DZES8_FEATURES.singleTreeMinCrownM).toBe(4);
    });

    it('organic farms are deemed compliant with ДЗЕС 1 and 3–7, never 2, 8 or 9', () => {
        expect(DZES_EXEMPTIONS.organicDeemedCompliant).toEqual(['1', '3', '4', '5', '6', '7']);
        expect(DZES_EXEMPTIONS.smallFarmHa).toBe(10);
    });

    it('is dated by its newest order', () => {
        const newest = Object.values(LEGAL_SOURCES)
            .map((s) => s.date)
            .sort()
            .at(-1);
        expect(RULES_AS_OF).toBe(newest);
        // The ministry's own copy, or the State Gazette (ДВ) that published it.
        for (const s of Object.values(LEGAL_SOURCES)) {
            expect(s.url).toMatch(/^https:\/\/(www\.mzh\.government\.bg|dv\.parliament\.bg)\//);
        }
    });
});

describe('the orders read for #3522: the methodology and the eco-scheme', () => {
    it('cites the methodology, its 2025 amendment and Наредба № 3 with their dates', () => {
        expect(LEGAL_SOURCES.methodology2024).toMatchObject({ date: '2024-09-05' });
        expect(LEGAL_SOURCES.methodology2025).toMatchObject({ date: '2025-07-25' });
        expect(LEGAL_SOURCES.methodology2025.title).toContain('РД 09-792');
        expect(LEGAL_SOURCES.ecoSchemes.title).toContain('10.03.2023');
    });

    it('ЗИУ 2.12 and 8.4 as the amendment writes them', () => {
        expect(NITROGEN_SPLIT).toMatchObject({ slopeOverPct: 10, maxKgPerDecare: 8, preSowingShare: 1 / 3 });
        expect(SPRAY_MIXING_MIN_DISTANCE_M).toBe(100);
    });

    it('the eco-scheme sets no size floor, so a tree group still has none', () => {
        expect(ECO_INFRASTRUCTURE.paidAreaM2).toMatchObject({ singleTree: 30, hedgeOrTreeRowPerM: 9, treeGroupPerM2: 1.5, fallowPerM2: 1 });
        expect(ECO_INFRASTRUCTURE.newBufferStripWidthM).toEqual([1, 20]);
        expect(ECO_INFRASTRUCTURE.fallowMaxShareOfArable).toBe(0.07);
        expect(DZES8_FEATURES.treeGroupMinM2).toBeNull();
    });

    it('a 50 m strip says which 5 m are grass', () => {
        expect(waterBuffer({ ...steep, inNvz: false }).grassedMetres).toBe(5);
        expect(waterBuffer({ ...gentle, inNvz: false }).grassedMetres).toBeNull();
    });
});
