import {
    normalizeCommodity,
    type CanonicalCommodity,
} from '@/lib/market/commodity-vocabulary';
import type { StateAidGroup } from './state-aid';

/**
 * What the partner insurer (agrozastrahovane.bg, «Аграр Базис») insures.
 *
 * Read from its General Conditions valid from 1 August 2026, clause 2, and its
 * 2027 product sheet, on 27 December 2026. A crop they do not list is not here:
 * lentils, vegetables, orchards and vines are not in the product.
 *
 * Two things are OURS. The tariff, a benchmark of 10%: asked on 27 December 2026,
 * they will not share theirs, and say only that it depends on the crop and the
 * place. What a farmer is shown says so. And when a crop is usually sown, where they name no season.
 *
 * NO user-facing strings live here. Keys double as i18n keys, so they stay
 * camelCase with no dots or hyphens; names come from `messages/`.
 */
export type InsuranceSeason = 'autumn' | 'spring';
/** In the order a form shows them. */
export const INSURANCE_GROUPS = ['cereals', 'maize', 'oilseeds', 'legumes', 'roots', 'other'] as const;
export type InsuranceGroup = (typeof INSURANCE_GROUPS)[number];

export interface InsuranceProduct {
    key: InsuranceProductKey;
    /**
     * A `peril` was one danger sold by itself. The insurer sells no such thing:
     * hail is the base and the rest is added to a crop. The three stay because an
     * installed app still sends them; no form of ours offers them.
     */
    kind: 'crop' | 'peril';
    group?: InsuranceGroup;
    /** The first is the usual one. Absent on a peril. */
    seasons?: readonly InsuranceSeason[];
    commodity?: CanonicalCommodity;
    /**
     * A winter cereal or winter rape of the insurer's list (clause 2, item 2).
     * Autumn-sown, it takes the frost and the late frost only together.
     */
    winterCrop?: true;
    /** Only maize for grain can be insured against drought. */
    drought?: true;
    /** Its group in the ordinance on state aid. Absent where the ordinance leaves it open. */
    aid?: StateAidGroup;
    /** Integer basis points. 1000 = 10 %. */
    tariffBp: number;
}

export const INSURANCE_PRODUCT_KEYS = [
    'wheat',
    'barley',
    'maize',
    'sunflower',
    'rapeseed',
    'rye',
    'triticale',
    'oats',
    'einkorn',
    'spelt',
    'emmer',
    'sorghum',
    'millet',
    'amaranth',
    'cerealMix',
    'maizeSilage',
    'maizeSeed',
    'flax',
    'poppy',
    'milkThistle',
    'mustard',
    'oilRadish',
    'peas',
    'fieldBeans',
    'vetch',
    'lupin',
    'soybean',
    'chickpea',
    'sugarBeet',
    'fodderBeet',
    'potatoes',
    'oilPumpkin',
    'horseradish',
    'caraway',
    'drought',
    'hail',
    'frost',
] as const;

export type InsuranceProductKey = (typeof INSURANCE_PRODUCT_KEYS)[number];

/** Provisional: see the note at the top. */
const TARIFF = { tariffBp: 1000 } as const;
const BOTH = ['autumn', 'spring'] as const;
const SPRING_FIRST = ['spring', 'autumn'] as const;
const SPRING = ['spring'] as const;
/** Spelt is named only among the winter crops. */
const AUTUMN = ['autumn'] as const;

export const INSURANCE_PRODUCTS: readonly InsuranceProduct[] = [
    { key: 'wheat', kind: 'crop', group: 'cereals', seasons: BOTH, commodity: 'wheat', winterCrop: true, aid: 'cereals', ...TARIFF },
    { key: 'barley', kind: 'crop', group: 'cereals', seasons: BOTH, commodity: 'barley', winterCrop: true, aid: 'cereals', ...TARIFF },
    { key: 'maize', kind: 'crop', group: 'maize', seasons: SPRING, commodity: 'maize', drought: true, aid: 'cereals', ...TARIFF },
    { key: 'sunflower', kind: 'crop', group: 'oilseeds', seasons: SPRING, commodity: 'sunflower', aid: 'oilseeds', ...TARIFF },
    { key: 'rapeseed', kind: 'crop', group: 'oilseeds', seasons: BOTH, commodity: 'rapeseed', winterCrop: true, aid: 'oilseeds', ...TARIFF },
    { key: 'rye', kind: 'crop', group: 'cereals', seasons: BOTH, commodity: 'rye', winterCrop: true, aid: 'cereals', ...TARIFF },
    { key: 'triticale', kind: 'crop', group: 'cereals', seasons: BOTH, winterCrop: true, aid: 'cereals', ...TARIFF },
    { key: 'oats', kind: 'crop', group: 'cereals', seasons: SPRING_FIRST, commodity: 'oats', winterCrop: true, aid: 'cereals', ...TARIFF },
    { key: 'einkorn', kind: 'crop', group: 'cereals', seasons: BOTH, winterCrop: true, aid: 'cereals', ...TARIFF },
    { key: 'spelt', kind: 'crop', group: 'cereals', seasons: AUTUMN, winterCrop: true, aid: 'cereals', ...TARIFF },
    { key: 'emmer', kind: 'crop', group: 'cereals', seasons: BOTH, aid: 'cereals', ...TARIFF },
    { key: 'sorghum', kind: 'crop', group: 'cereals', seasons: SPRING, aid: 'cereals', ...TARIFF },
    { key: 'millet', kind: 'crop', group: 'cereals', seasons: SPRING, aid: 'cereals', ...TARIFF },
    { key: 'amaranth', kind: 'crop', group: 'cereals', seasons: SPRING, ...TARIFF },
    { key: 'cerealMix', kind: 'crop', group: 'cereals', seasons: BOTH, ...TARIFF },
    { key: 'maizeSilage', kind: 'crop', group: 'maize', seasons: SPRING, ...TARIFF },
    { key: 'maizeSeed', kind: 'crop', group: 'maize', seasons: SPRING, ...TARIFF },
    { key: 'flax', kind: 'crop', group: 'oilseeds', seasons: SPRING, ...TARIFF },
    { key: 'poppy', kind: 'crop', group: 'oilseeds', seasons: SPRING, aid: 'oilseeds', ...TARIFF },
    { key: 'milkThistle', kind: 'crop', group: 'oilseeds', seasons: SPRING, ...TARIFF },
    { key: 'mustard', kind: 'crop', group: 'oilseeds', seasons: SPRING, aid: 'oilseeds', ...TARIFF },
    { key: 'oilRadish', kind: 'crop', group: 'oilseeds', seasons: SPRING, aid: 'oilseeds', ...TARIFF },
    { key: 'peas', kind: 'crop', group: 'legumes', seasons: SPRING_FIRST, commodity: 'peas', ...TARIFF },
    { key: 'fieldBeans', kind: 'crop', group: 'legumes', seasons: SPRING, ...TARIFF },
    { key: 'vetch', kind: 'crop', group: 'legumes', seasons: SPRING_FIRST, ...TARIFF },
    { key: 'lupin', kind: 'crop', group: 'legumes', seasons: SPRING, ...TARIFF },
    { key: 'soybean', kind: 'crop', group: 'legumes', seasons: SPRING, commodity: 'soybean', ...TARIFF },
    { key: 'chickpea', kind: 'crop', group: 'legumes', seasons: SPRING, ...TARIFF },
    { key: 'sugarBeet', kind: 'crop', group: 'roots', seasons: SPRING, ...TARIFF },
    { key: 'fodderBeet', kind: 'crop', group: 'roots', seasons: SPRING, ...TARIFF },
    { key: 'potatoes', kind: 'crop', group: 'roots', seasons: SPRING, ...TARIFF },
    { key: 'oilPumpkin', kind: 'crop', group: 'roots', seasons: SPRING, ...TARIFF },
    { key: 'horseradish', kind: 'crop', group: 'roots', seasons: SPRING, ...TARIFF },
    { key: 'caraway', kind: 'crop', group: 'other', seasons: SPRING, ...TARIFF },
    { key: 'drought', kind: 'peril', ...TARIFF },
    { key: 'hail', kind: 'peril', ...TARIFF },
    { key: 'frost', kind: 'peril', ...TARIFF },
] as const;

/** What a form offers. */
export const INSURED_CROPS: readonly InsuranceProduct[] = INSURANCE_PRODUCTS.filter((p) => p.kind === 'crop');

export type InsuredCropKey = Exclude<InsuranceProductKey, 'drought' | 'hail' | 'frost'>;
export const INSURED_CROP_KEYS = INSURED_CROPS.map((p) => p.key) as [InsuredCropKey, ...InsuredCropKey[]];

/**
 * Crops the shared vocabulary does not name, as they are written on a parcel.
 * Matched against its words with a space on each side, so a stem starts a word.
 */
const WRITTEN_AS: readonly (readonly [InsuranceProductKey, RegExp])[] = [
    ['triticale', / (тритикале|triticale)/],
    ['einkorn', / (лимец|einkorn)/],
    ['spelt', / (спелта?|spelt) /],
    ['emmer', / (емер|двузърнест|emmer)/],
    ['sorghum', / (сорго|sorghum)/],
    ['millet', / (просо|millet)/],
    ['amaranth', / (амарант|amaranth)/],
    ['flax', / (лен|flax|linseed) /],
    ['poppy', / (мак|poppy) /],
    ['milkThistle', / (бял трън|магарешки бодил|milk thistle)/],
    ['mustard', / (синап|mustard)/],
    ['oilRadish', / (маслодайна ряпа|oil radish)/],
    // Green beans are a vegetable, which they do not insure.
    ['fieldBeans', /(?<! зелен)(?<! green) (фасул|beans?) /],
    ['vetch', / (фий|vetch)/],
    ['lupin', / (лупина|lupin)/],
    ['chickpea', / (нахут|chickpea)/],
    ['sugarBeet', / (захарно цвекло|sugar beet)/],
    ['fodderBeet', / ((фуражно|кръмно) цвекло|fodder beet)/],
    ['potatoes', / (картоф|potato)/],
    ['oilPumpkin', / (маслодайна тиква|oil pumpkin)/],
    ['horseradish', / (хрян|horseradish)/],
    ['caraway', / (кимион|caraway)/],
];

/**
 * Map a parcel's crop to its product, so a wheat parcel opens on wheat.
 *
 * Normalisation is REQUIRED, not defensive: a parcel's crop is free text such
 * as "Winter Wheat", and an exact match would preselect nothing for most.
 */
export function productForCrop(
    cropType: string | null | undefined,
): InsuranceProductKey | null {
    if (typeof cropType !== 'string' || cropType.trim() === '') return null;
    const said = cropType.toLowerCase();

    // Whole string first: case and the Bulgarian spellings are in the shared
    // table. Then token by token, because it does not carry varietal names:
    // normalizeCommodity('Winter Wheat') is null. Split on non-letters rather
    // than substring-matching: 'ryegrass' must not match 'rye'.
    const tokens = said.split(/[^\p{L}]+/u).filter(Boolean);
    const known = [cropType, ...tokens].map((word) => cropFor(normalizeCommodity(word))).find(Boolean) ?? null;
    if (known === 'maize') {
        // The use decides: only maize for grain is insured against drought.
        if (/силаж|silage/.test(said)) return 'maizeSilage';
        if (/семепроизв|семена|seed/.test(said)) return 'maizeSeed';
        return /захарна|сладка|sweet|пуканк|popcorn/.test(said) ? null : known;
    }
    if (known) return known;
    const words = ` ${tokens.join(' ')} `;
    return WRITTEN_AS.find(([, written]) => written.test(words))?.[0] ?? null;
}

/** Sown in autumn or in spring, when the crop's own name says it («Зимна пшеница»). */
export function seasonForCrop(
    product: InsuranceProduct,
    cropType: string | null | undefined,
): InsuranceSeason | null {
    const [usual] = product.seasons ?? [];
    if (!usual) return null;
    const said = (cropType ?? '').toLowerCase();
    const named = /зим|есен|winter|autumn/.test(said) ? 'autumn' : /пролет|spring/.test(said) ? 'spring' : null;
    return named && product.seasons?.includes(named) ? named : usual;
}

function cropFor(commodity: CanonicalCommodity | null): InsuranceProductKey | null {
    if (!commodity) return null;
    const product = INSURANCE_PRODUCTS.find(
        (p) => p.kind === 'crop' && p.commodity === commodity,
    );
    return product ? product.key : null;
}

export function getProduct(key: string): InsuranceProduct | undefined {
    return INSURANCE_PRODUCTS.find((p) => p.key === key);
}
