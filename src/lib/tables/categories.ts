/**
 * The category a word in a farmer's table names (#3899). Beginnings of words,
 * since «Торове», «наторяване» and «тор» are one thing to the person.
 *
 * @module lib/tables/categories
 */
const COSTS: ReadonlyArray<readonly [string, RegExp]> = [
    ['PAYROLL', /заплат|възнагражд|осигуров|payroll|salar|wage/i],
    ['RENT', /рент|аренд|наем|\brent\b|lease/i],
    ['PESTICIDE', /препарат|хербицид|фунгицид|инсектицид|пестицид|раст\S* защит|pesticid|herbicid|fungicid/i],
    ['FERTILIZER', /(?<!\p{L})(?:тор|торове|торене|наторяване)(?!\p{L})|селитра|карбамид|fertili[sz]er/iu],
    ['FUEL', /горив|нафта|дизел|бензин|газьол|fuel|diesel/i],
    ['SEED', /семе|посевен|seed/i],
    ['DEPRECIATION', /амортиз|depreciat/i],
    ['CREDIT', /кредит|лихв|лизинг|credit|interest/i],
    ['SERVICE', /услуг|ремонт|сервиз|транспорт|service|repair/i],
    ['OTHER', /(?<!\p{L})(?:друг|разни)|\bother\b/iu],
];

const PRODUCTS: ReadonlyArray<readonly [string, RegExp]> = [
    ['AMENDMENT', /подобрител|amendment/i],
    ...COSTS.filter(([category]) => ['PESTICIDE', 'FERTILIZER', 'FUEL', 'SEED', 'OTHER'].includes(category)),
];

const named = (of: typeof COSTS, text: string): string | null => {
    const word = text.trim();
    // The product's own keys, for a table that was exported from it.
    return of.find(([category, words]) => category === word.toUpperCase() || words.test(word))?.[0] ?? null;
};

export const costCategoryNamed = (text: string) => named(COSTS, text);
export const productCategoryNamed = (text: string) => named(PRODUCTS, text);
/** Those a person can choose for the rows that name none. */
export const COST_CATEGORY_KEYS = COSTS.map(([category]) => category);
export const PRODUCT_CATEGORIES = ['SEED', 'FERTILIZER', 'AMENDMENT', 'FUEL', 'OTHER'] as const;
