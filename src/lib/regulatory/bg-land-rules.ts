/**
 * Bulgarian land rules for slopes, water and landscape features — read from
 * the ORIGINAL orders, versioned, each number with its source (#3522, epic
 * #3521, owner 2026-12-17).
 *
 * The roadmap that started this work carried its own table of these rules. It
 * is NOT the source, and reading the orders found it wrong in four places:
 *
 *   1. Over 12° it said nitrogen is banned outright. The nitrate programme
 *      forbids soil-improving substances over 12° WITHOUT a scheme for that
 *      plot by a fertilising specialist and an erosion specialist — a
 *      condition, not a ban.
 *   2. It said РД 09-769/2025 amended ДЗЕС 5. That order changes ДЗЕС 1 only.
 *   3. It missed РД 09-566/26.05.2026: rotation from 30 ha (was 10), and
 *      wholly organic farms count as meeting ДЗЕС 1, 3, 4, 5, 6 and 7.
 *   4. It gave tree groups a 100 m² minimum. Neither the ДЗЕС orders nor the
 *      ministry's handbook state one — `treeGroupMinM2` is null until a source
 *      that does is read.
 *
 * Percent and degrees are NOT interchangeable here. ДЗЕС 4/5/6 are written in
 * percent ("10%"); the nitrate programme in degrees ("6°", "12°"); ДЗЕС 4
 * pairs them loosely ("до 10,0% или до 6°", although 10% is 5.71° and 6° is
 * 10.5%). Each rule keeps the unit its order uses, and callers pass both.
 */

export interface LegalSource {
    readonly id: string;
    readonly title: string;
    /** The order's date, ISO. */
    readonly date: string;
    readonly url: string;
}

export const LEGAL_SOURCES = {
    dzesBase: {
        id: 'dzes-base',
        title: 'Заповед № РД 09-786/20.07.2023 г. за стандартите за ДЗЕС',
        date: '2023-07-20',
        url: 'https://www.mzh.government.bg/media/filer_public/2023/07/24/dzes_zapoved.pdf',
    },
    dzes2024: {
        id: 'dzes-2024',
        title: 'Заповед № РД 09-874/08.08.2024 г. за изменение на ДЗЕС (ДЗЕС 5, 6, 7, 8)',
        date: '2024-08-08',
        url: 'https://www.mzh.government.bg/media/filer_public/2024/08/15/zapoved_izmenenie_na_dzes.pdf',
    },
    dzes2025: {
        id: 'dzes-2025',
        title: 'Заповед № РД 09-769/16.07.2025 г. за изменение на ДЗЕС (ДЗЕС 1)',
        date: '2025-07-16',
        url: 'https://www.mzh.government.bg/media/filer_public/2025/07/16/rd09-zapoved-za-deynostta-na-m_rd09-76916_07_2025_1-1.pdf',
    },
    dzes2026: {
        id: 'dzes-2026',
        title: 'Заповед № РД 09-566/26.05.2026 г. за изменение на ДЗЕС (ДЗЕС 1, 7, биологични стопанства)',
        date: '2026-05-26',
        url: 'https://www.mzh.government.bg/media/filer_public/2026/05/27/rd09-zapoved-za-deynostta-na-m_rd09-566_26_05_2026_1.pdf',
    },
    nvzProgramme: {
        id: 'nvz-programme-2024',
        title:
            'Програма от мерки за ограничаване и предотвратяване на замърсяването с нитрати от земеделски '
            + 'източници в уязвимите зони 2024–2027 (заповеди РД 09-806/25.07.2024 и РД-620/10.07.2024)',
        date: '2024-07-25',
        url: 'https://www.mzh.government.bg/media/filer_public/2024/08/21/programa_2024-2027.pdf',
    },
    nvzAmendment2025: {
        id: 'nvz-programme-2025',
        title:
            'Заповед № РД 09-564/06.06.2025 и № РД-266/17.04.2025 за изменение на Програмата от мерки '
            + 'в уязвимите зони (т. I.1.1 — Южна България)',
        date: '2025-06-06',
        url: 'https://www.mzh.government.bg/media/filer_public/2025/10/08/rd09-zapoved-za-deynostta-na-m_rd09-56406_06_2025_1.pdf',
    },
    methodology2024: {
        id: 'methodology-2024',
        title:
            'Заповед № РД 09-952/05.09.2024 г. за утвърждаване на Методика за прилагане на предварителните '
            + 'условия (ДВ, бр. 78 от 13.09.2024 г.)',
        date: '2024-09-05',
        url: 'https://dv.parliament.bg/DVWeb/showMaterialDV.jsp?idMat=227880',
    },
    methodology2025: {
        id: 'methodology-2025',
        title:
            'Заповед № РД 09-792/25.07.2025 г. за изменение и допълнение на Методиката за прилагане на '
            + 'предварителните условия (ДВ, бр. 64 от 05.08.2025 г.)',
        date: '2025-07-25',
        url: 'https://dv.parliament.bg/DVWeb/showMaterialDV.jsp?idMat=236423',
    },
    ecoSchemes: {
        id: 'naredba-3-2023',
        title:
            'Наредба № 3 от 10.03.2023 г. за условията и реда за прилагане на интервенциите под формата на '
            + 'директни плащания (ДВ, бр. 23 от 2023 г.; изм. ДВ, бр. 16 от 25.02.2025 г.)',
        date: '2025-02-25',
        url: 'https://www.mzh.government.bg/media/filer_public/2023/11/21/naredba_3.pdf',
    },
} as const satisfies Record<string, LegalSource>;

/** The newest order these rules reflect. Bump it, and re-read, when one lands. */
export const RULES_AS_OF = '2026-05-26';

// Not read, for the record (#3522): ПДЗП — Правила за добра земеделска
// практика, РД 09-1042/01.10.2024 — voluntary outside the zones, text not
// reached; and «РД 09-965/2024», which the epic named, does not exist.

// ── Units ─────────────────────────────────────────────────────────────────

export const degToPct = (deg: number): number => Math.tan((deg * Math.PI) / 180) * 100;
export const pctToDeg = (pct: number): number => (Math.atan(pct / 100) * 180) / Math.PI;

// ── Slope bands (nitrate programme, degrees) ─────────────────────────────

export type SlopeBand = 'under3' | 'from3to6' | 'from6to12' | 'over12';

/**
 * The nitrate programme's bands, by DEGREES (section II). A slope exactly on
 * a boundary falls in the upper band: the programme writes "от 3 до 6°" and
 * "по-голям от 6", so 6.0° is treated as the stricter side — erring toward
 * the rule, never away from it.
 */
export function slopeBand(slopeDeg: number): SlopeBand {
    if (slopeDeg < 3) return 'under3';
    if (slopeDeg < 6) return 'from3to6';
    if (slopeDeg <= 12) return 'from6to12';
    return 'over12';
}

// ── ДЗЕС 5 — tillage on slopes (percent) ─────────────────────────────────

/** ДЗЕС 5 applies on parcels with a slope over this percent (base order, II.3). */
export const DZES5_SLOPE_PCT = 10;

export const DZES5_ARABLE_OPTIONS = [
    'cross-slope',
    'contour',
    'vertical-non-inversion',
    'minimum',
    'strip',
    'no-till',
] as const;

// ── Water buffers (ДЗЕС 4, percent; nitrate programme, degrees) ──────────

export interface BufferInput {
    readonly slopePct: number;
    readonly slopeDeg: number;
    readonly inNvz: boolean;
    /** Fertilising with the liquid fraction of manure. */
    readonly liquidFraction?: boolean;
    /** A wholly organic farm — counts as meeting ДЗЕС 4 since РД 09-566/2026. */
    readonly organicFarm?: boolean;
}

export interface BufferRequirement {
    /** The widest strip that applies, in metres from the bank at high water. */
    readonly metres: number;
    /**
     * Of a 50 m ДЗЕС 4 strip (over 10%), the part that must be grassed: the
     * first 5 m from the water. The other 45 m may be worked and sown, but not
     * fertilised or treated (methodology, чл. 11, ал. 7, as amended by
     * РД 09-792/2025). Null for the narrower strips, which the order does not
     * split.
     */
    readonly grassedMetres: number | null;
    /** Every rule that set a width, so the card can say why. */
    readonly because: readonly { readonly rule: 'dzes4' | 'nvz'; readonly metres: number; readonly source: string }[];
    /** ДЗЕС 4 forbids plant protection products in its strip too; the programme only fertiliser. */
    readonly noSprayMetres: number;
}

/**
 * The no-fertiliser strip along surface water a parcel needs: the WIDEST of
 * ДЗЕС 4 (base order, II.2) and, inside a nitrate vulnerable zone, the
 * programme (section I.12–13 and II).
 */
export function waterBuffer(input: BufferInput): BufferRequirement {
    const because: { rule: 'dzes4' | 'nvz'; metres: number; source: string }[] = [];

    if (!input.organicFarm) {
        // ДЗЕС 4: up to 5.0% (3°) — 5 m, 10 m with the liquid fraction; up to
        // 10.0% (6°) — 10 m; 10% and over — 50 m.
        let dzes4 = input.slopePct <= 5 ? 5 : input.slopePct < 10 ? 10 : 50;
        if (input.liquidFraction && input.slopePct <= 5) dzes4 = 10;
        because.push({ rule: 'dzes4', metres: dzes4, source: LEGAL_SOURCES.dzesBase.id });
    }

    if (input.inNvz) {
        // Flat ground: 5 m, 10 m with the liquid fraction (I.12–13). On a slope
        // (section II): 10 m; over 6°: no fertilising within 50 m. The
        // programme never says where "равнинни терени" end, so this borrows
        // ДЗЕС 4's definition — flat is under 3° (5.0%) — rather than invent one.
        let nvz: number;
        if (input.slopeDeg > 6) nvz = 50;
        else if (input.slopeDeg >= 3) nvz = 10;
        else nvz = input.liquidFraction ? 10 : 5;
        because.push({ rule: 'nvz', metres: nvz, source: LEGAL_SOURCES.nvzProgramme.id });
    }

    const dzes4 = because.find((b) => b.rule === 'dzes4')?.metres ?? 0;
    return {
        metres: Math.max(0, ...because.map((b) => b.metres)),
        because,
        noSprayMetres: dzes4,
        grassedMetres: dzes4 === 50 ? DZES4_GRASSED_OF_50_M : null,
    };
}

// ── Nitrogen on slopes inside a nitrate vulnerable zone ──────────────────

export type NitrogenSlopeRule =
    | 'standard'
    /** 3–6°: anti-erosion measures are mandatory (II.5). */
    | 'anti-erosion'
    /** 6–12°: stricter measures, soil-improving substances placed in the soil (II.7). */
    | 'anti-erosion-subsurface'
    /** Over 12°: none without a scheme by a fertilising AND an erosion specialist (II.8). */
    | 'specialist-scheme';

export function nitrogenSlopeRule(slopeDeg: number, inNvz: boolean): NitrogenSlopeRule {
    if (!inNvz) return 'standard';
    const band = slopeBand(slopeDeg);
    if (band === 'from3to6') return 'anti-erosion';
    if (band === 'from6to12') return 'anti-erosion-subsurface';
    if (band === 'over12') return 'specialist-scheme';
    return 'standard';
}

// ── Winter ban on nitrogen inside nitrate vulnerable zones (I.1) ─────────

export interface SeasonalBan {
    readonly id: 'south' | 'north' | 'autumn-crops' | 'bare-for-sowing' | 'new-orchards';
    /** MM-DD, inclusive. The ban spans the new year. */
    readonly from: string;
    readonly to: string;
}

export const NVZ_WINTER_BANS: readonly SeasonalBan[] = [
    { id: 'south', from: '11-01', to: '02-20' },
    { id: 'north', from: '11-01', to: '02-25' },
    { id: 'autumn-crops', from: '11-01', to: '02-05' },
    { id: 'bare-for-sowing', from: '11-01', to: '02-25' },
    { id: 'new-orchards', from: '11-15', to: '02-25' },
];

/**
 * The provinces in each half of the country for the winter ban (I.1.1–1.2),
 * as region codes from `@/lib/geo/bulgaria-regions` — a bare «София» cannot
 * say which of the two Sofia provinces it means.
 *
 * SOUTH is as amended by РД 09-564/РД-266 (2025), which added Кърджали,
 * Кюстендил, Перник, Смолян, София and София-град to the programme's eight.
 * Without them a zone parcel in those six provinces matched NO ban (#3524 shipped
 * the 2024 list). The two halves now cover all 28 provinces exactly once.
 */
export const NVZ_SOUTH_PROVINCES = [
    'BG-01', 'BG-02', 'BG-09', 'BG-10', 'BG-13', 'BG-14', 'BG-16', 'BG-20', 'BG-21', 'BG-22', 'BG-23',
    'BG-24', 'BG-26', 'BG-28',
] as const;
export const NVZ_NORTH_PROVINCES = [
    'BG-03', 'BG-04', 'BG-05', 'BG-06', 'BG-07', 'BG-08', 'BG-11', 'BG-12', 'BG-15', 'BG-17', 'BG-18',
    'BG-19', 'BG-25', 'BG-27',
] as const;

/** Which winter ban applies to a province, or null for a code that is not a province. */
export function nvzWinterBanFor(regionCode: string): SeasonalBan | null {
    const half = (NVZ_SOUTH_PROVINCES as readonly string[]).includes(regionCode)
        ? 'south'
        : (NVZ_NORTH_PROVINCES as readonly string[]).includes(regionCode)
          ? 'north'
          : null;
    return half ? (NVZ_WINTER_BANS.find((b) => b.id === half) ?? null) : null;
}

/** The programme's annual nitrogen ceiling, organic and mineral together (I.5a). */
export const NVZ_N_CEILING_KG_PER_DECARE = 17;

/** Of ДЗЕС 4's 50 m strip, the grassed part (methodology чл. 11, ал. 7; РД 09-792/2025). */
export const DZES4_GRASSED_OF_50_M = 5;

/**
 * ЗИУ 2.12 (methodology, as amended by РД 09-792/2025): on slopes over 10%,
 * more than 8 kg of nitrogen (active substance) per decare from mineral
 * fertiliser is split in two — up to a third before sowing or planting, the
 * rest as top-dressing — and no part exceeds 8 kg/dka. A ЗИУ under the
 * nitrates directive, so inside a zone.
 */
export const NITROGEN_SPLIT = {
    slopeOverPct: 10,
    maxKgPerDecare: 8,
    preSowingShare: 1 / 3,
    source: LEGAL_SOURCES.methodology2025.id,
} as const;

export function nitrogenSplitApplies(slopePct: number, inNvz: boolean): boolean {
    return inNvz && slopePct > NITROGEN_SPLIT.slopeOverPct;
}

/**
 * ЗИУ 8.4: the place where a spray solution is MIXED is at least 100 m from
 * administrative and residential buildings (bar the farmyard's own),
 * registered livestock sites including apiaries, feed plants and stores,
 * and protected areas (methodology, as amended by РД 09-792/2025). For the
 * beekeepers' notice (#3620).
 */
export const SPRAY_MIXING_MIN_DISTANCE_M = 100;

// ── ДЗЕС 6 — soil cover (as amended by РД 09-874/2024) ───────────────────

export const DZES6 = {
    from: '06-01',
    to: '09-30',
    arableShare: 0.8,
    permanentCropShare: 0.5,
    nextCropWithinDays: 14,
    nextCropRapeseedWithinDays: 21,
    source: LEGAL_SOURCES.dzes2024.id,
} as const;

// ── ДЗЕС 8 — landscape features to keep (as amended by РД 09-874/2024) ───

export const DZES8_FEATURES = {
    singleTreeMinCrownM: 4,
    treeRowMinCrownM: 4,
    treeRowMaxCrownGapM: 5,
    treeGroupMaxHa: 0.3,
    /**
     * NOT in the orders or the handbook — the roadmap's 100 m² is unsourced.
     * Null until a source that states a minimum is read.
     */
    treeGroupMinM2: null as number | null,
    fieldMarginWidthM: [1, 15] as const,
    hedgerowWidthM: [1, 15] as const,
    /** No cutting of hedges and trees in the bird breeding season. */
    noCuttingFrom: '03-01',
    noCuttingTo: '07-31',
    source: LEGAL_SOURCES.dzes2024.id,
} as const;

// ── Eco-scheme for ecological infrastructure (Наредба № 3/2023, чл. 39) ───

/**
 * What the eco-scheme pays for, read from Наредба № 3 of 10.03.2023 as amended
 * by ДВ бр. 16/2025 (#3522). It sets NO minimum size for any element — a tree
 * group included — so nothing here is a threshold for suggesting one. What
 * it does set: how each element converts to paid area (приложение № 13:
 * conversion × weighting = m² of ecological infrastructure), the new buffer
 * strips' width, the fallow cap, and the upkeep outside the nesting season
 * (приложение № 12) with no plant protection products on declared elements.
 */
export const ECO_INFRASTRUCTURE = {
    /** m² of ecological infrastructure per unit (per m, per tree, per m²). */
    paidAreaM2: {
        hedgeOrTreeRowPerM: 9,
        singleTree: 30,
        treeGroupPerM2: 1.5,
        erosionBeltPerM2: 1.5,
        fieldMarginPerM: 9,
        wetlandPerM2: 1.5,
        riparianZonePerM: 9,
        terracePerM: 9,
        forestEdgeStripPerM: 9,
        bufferStripPerM: 9,
        fallowPerM2: 1,
    },
    newBufferStripWidthM: [1, 20] as const,
    fallowMaxShareOfArable: 0.07,
    /** Upkeep only outside the birds' nesting season (приложение № 12). */
    nestingFrom: '04-01',
    nestingTo: '07-30',
    source: LEGAL_SOURCES.ecoSchemes.id,
} as const;

// ── Who the ДЗЕС checks reach ─────────────────────────────────────────────

export const DZES_EXEMPTIONS = {
    /** Farms up to this size are exempt from ДЗЕС checks and penalties (РД 09-874/2024, III.I). */
    smallFarmHa: 10,
    /** Wholly organic farms count as meeting these standards (РД 09-566/2026, VI). */
    organicDeemedCompliant: ['1', '3', '4', '5', '6', '7'] as const,
    organicFrom: '2026-05-26',
} as const;
