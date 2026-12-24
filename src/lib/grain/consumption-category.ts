import type { CostCategory, ItemCategory } from '@prisma/client';

/**
 * Which cost heading a product's money belongs under, bought or used.
 *
 * One table for both sides on purpose: a purchase filed under «Торове» whose
 * consumption reads as «Други» would show a farmer the same bag twice under two
 * names. A soil amendment is a fertiliser to every form and report here, and
 * grain that was bought in has no heading of its own.
 *
 * A `Record` over the enum, so a new product category does not compile until
 * somebody has decided where its cost goes.
 */
const COST_CATEGORY_BY_ITEM: Record<ItemCategory, CostCategory> = {
    SEED: 'SEED',
    PESTICIDE: 'PESTICIDE',
    FERTILIZER: 'FERTILIZER',
    AMENDMENT: 'FERTILIZER',
    FUEL: 'FUEL',
    HARVESTED_PRODUCE: 'OTHER',
    OTHER: 'OTHER',
};

export function costCategoryForItem(category: ItemCategory): CostCategory {
    return COST_CATEGORY_BY_ITEM[category];
}
