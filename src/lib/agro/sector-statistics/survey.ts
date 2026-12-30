/**
 * Bulgarian farming in figures, from МЗХ: the farm survey of 2023, and the two
 * yearly counts as they stood when this file was written (owner, 2026-12-29:
 * "add this data to the assistant knowledge").
 *
 * The survey runs every three years, so it lives here, transcribed and checked
 * against the publication. The yearly counts are refreshed by the weekly
 * `farm-sector-figures` job into `FarmSectorFigure`; the ones here answer until
 * it has run, and are what it checks a new document against.
 *
 * The survey covers farms ABOVE the thresholds of Annex II of Regulation (EU)
 * 2018/1091, so the very smallest are not in it, and its numbers never add up
 * with the register's: the same farm is usually in both.
 */

/** The parts the assistant asks for, one per call. */
export const SECTOR_TOPICS = ['overview', 'size', 'regions', 'production'] as const;
export type SectorTopic = (typeof SECTOR_TOPICS)[number];

export interface StatisticsSource {
    readonly title: string;
    readonly publisher: 'МЗХ';
    /** `YYYY-MM-DD`. */
    readonly published: string;
    readonly url: string;
}

export type FigureKind = 'registered-farmers' | 'direct-payment-applications';

export interface SectorFigure {
    readonly kind: FigureKind;
    /** `2025/2026` for the register's farming year, `2026` for a campaign. */
    readonly period: string;
    readonly value: number;
    /** The declared area of a campaign, whole hectares. */
    readonly areaHa: number | null;
    /** The year was not over when it was counted. */
    readonly provisional: boolean;
    /** `YYYY-MM`, for a provisional count. */
    readonly asOf: string | null;
    readonly source: StatisticsSource;
}

const MZH = 'https://www.mzh.government.bg';

const REPORT_2026: StatisticsSource = {
    title: 'Аграрен доклад 2026',
    publisher: 'МЗХ',
    published: '2026-11-27',
    url: `${MZH}/media/filer_public/2026/11/27/ad_2026_web.pdf`,
};

const registered = (period: string, value: number, asOf: string | null = null): SectorFigure => ({
    kind: 'registered-farmers', period, value, areaHa: null, provisional: asOf !== null, asOf, source: REPORT_2026,
});

const campaign = (year: number, value: number, areaHa: number, published: string, slug: string): SectorFigure => ({
    kind: 'direct-payment-applications',
    period: String(year),
    value,
    areaHa,
    provisional: false,
    asOf: null,
    source: { title: `Кампания ${year} приключи`, publisher: 'МЗХ', published, url: `${MZH}/bg/press-center/novini/${slug}/` },
});

export const BASELINE_FIGURES: readonly SectorFigure[] = [
    registered('2020/2021', 76_965),
    registered('2021/2022', 72_371),
    registered('2022/2023', 70_677),
    registered('2023/2024', 67_742),
    registered('2024/2025', 66_579),
    registered('2025/2026', 64_097, '2026-06'),
    campaign(2024, 63_431, 3_873_722, '2024-07-09', 'kampaniya-2024-priklyuchi-s-podadeni-63-431-zayavl'),
    campaign(2025, 62_808, 3_858_429, '2025-06-11', 'kampaniya-2025-za-direktni-plashaniya-priklyuchi'),
    campaign(2026, 61_326, 3_850_697, '2026-06-22', 'kampaniya-2026-priklyuchi-s-podadeni-61-326-zayavl'),
];

/** The survey's own page: a file named for a later year is the next survey. */
export const SURVEY_PAGE = `${MZH}/bg/statistika-i-analizi/izsledvane-strukturata-zemedelskite-stopanstva/danni/`;

interface LegalForm { readonly name: string; readonly farms: number; readonly areaHa: number }
interface SizeClass { readonly fromEur: number; readonly farms: number; readonly outputThousandEur: number }
interface Region { readonly name: string; readonly farms: number; readonly farms2020: number; readonly areaHa: number }
interface Crop { readonly name: string; readonly farms: number; readonly areaHa: number }
interface Animal { readonly name: string; readonly farms: number; readonly farms2020: number; readonly animals: number }

export const SURVEY = {
    year: 2023,
    previousYear: 2020,
    source: {
        title: 'Интегрирана статистика за земеделските стопанства 2023 (№ 461)',
        publisher: 'МЗХ',
        published: '2026-02-13',
        url: `${MZH}/media/filer_public/2026/02/13/ra461-bg_ifs2023_results-1.pdf`,
    } satisfies StatisticsSource,
    farms: 69_742,
    farms2020: 92_453,
    /** Utilised agricultural area, the common pastures included. */
    areaHa: 4_386_571,
    areaHa2020: 4_522_199,
    outputThousandEur: 4_541_286,
    withInternet: 31_801,
    withManagementSoftware: 3_219,
    withLivestock: 28_960,
    withLivestock2020: 43_735,
    legalForms: [
        { name: 'физически лица', farms: 59_480, areaHa: 1_540_797 },
        { name: 'търговски дружества', farms: 7_956, areaHa: 1_903_122 },
        { name: 'еднолични търговци', farms: 1_342, areaHa: 462_208 },
        { name: 'кооперации', farms: 666, areaHa: 437_508 },
        { name: 'сдружения и други', farms: 298, areaHa: 42_936 },
    ] satisfies LegalForm[],
    /** By standard output: a calculated yearly production value, not sales or profit. */
    sizes: [
        { fromEur: 0, farms: 9_560, outputThousandEur: 10_469 },
        { fromEur: 2_000, farms: 10_023, outputThousandEur: 29_652 },
        { fromEur: 4_000, farms: 12_529, outputThousandEur: 72_330 },
        { fromEur: 8_000, farms: 10_348, outputThousandEur: 114_182 },
        { fromEur: 15_000, farms: 7_540, outputThousandEur: 146_943 },
        { fromEur: 25_000, farms: 8_155, outputThousandEur: 285_106 },
        { fromEur: 50_000, farms: 4_796, outputThousandEur: 334_153 },
        { fromEur: 100_000, farms: 3_183, outputThousandEur: 499_523 },
        { fromEur: 250_000, farms: 3_608, outputThousandEur: 3_048_927 },
    ] satisfies SizeClass[],
    regions: [
        { name: 'Северозападен', farms: 7_949, farms2020: 10_535, areaHa: 921_773 },
        { name: 'Северен централен', farms: 8_382, farms2020: 10_423, areaHa: 776_854 },
        { name: 'Североизточен', farms: 8_472, farms2020: 11_379, areaHa: 792_402 },
        { name: 'Югоизточен', farms: 12_245, farms2020: 14_618, areaHa: 823_261 },
        { name: 'Югозападен', farms: 12_920, farms2020: 17_303, areaHa: 454_993 },
        { name: 'Южен централен', farms: 19_773, farms2020: 28_195, areaHa: 617_287 },
    ] satisfies Region[],
    crops: [
        { name: 'обработваема земя', farms: 42_105, areaHa: 3_277_535 },
        { name: 'зърнени култури', farms: 27_648, areaHa: 1_990_472 },
        { name: 'маслодайни култури', farms: 19_130, areaHa: 959_428 },
        { name: 'фуражни култури', farms: 17_474, areaHa: 129_715 },
        { name: 'ароматни и медицински култури', farms: 4_479, areaHa: 42_261 },
        { name: 'пресни зеленчуци (с дини, пъпеши и ягоди)', farms: 8_556, areaHa: 20_263 },
        { name: 'овощни насаждения', farms: 17_747, areaHa: 56_964 },
        { name: 'лозя', farms: 9_213, areaHa: 30_565 },
        { name: 'постоянно затревени площи', farms: 32_494, areaHa: 1_018_271 },
    ] satisfies Crop[],
    animals: [
        { name: 'говеда', farms: 14_690, farms2020: 23_489, animals: 553_232 },
        { name: 'млечни крави', farms: 7_709, farms2020: 14_871, animals: 191_593 },
        { name: 'биволи', farms: 488, farms2020: 643, animals: 20_029 },
        { name: 'овце', farms: 10_708, farms2020: 16_128, animals: 1_056_799 },
        { name: 'кози', farms: 3_482, farms2020: 6_781, animals: 161_533 },
        { name: 'свине', farms: 2_265, farms2020: 2_591, animals: 686_018 },
        { name: 'птици', farms: 9_231, farms2020: 15_489, animals: 18_237_526 },
        { name: 'пчелни семейства', farms: 2_343, farms2020: 3_270, animals: 146_751 },
    ] satisfies Animal[],
} as const;
