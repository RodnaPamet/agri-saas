/**
 * What is in «Склад», for the assistant to say (#3977; owner, 2026-12-26: the
 * products, the quantities and the prices).
 *
 * One row for a product and a unit, added up over its lots: a farmer asks how
 * much urea there is, not what is in lot П-2. Kilograms and litres of one
 * product stay two rows. Harvested grain is left out: it has bins, contracts
 * and «Калкулатор», and a second figure for it would disagree with theirs.
 */
import { listItems } from '@/app-layer/usecases/catalog';
import { listLots } from '@/app-layer/usecases/inventory';
import type { RequestContext } from '@/app-layer/types';

import { fold } from './place';

/** How many lots are added up, and how many products are told. */
const LOTS = 1000;
const PRODUCTS = 40;

export interface StockRow {
    readonly id: string;
    readonly product: string;
    readonly onHand: number;
    readonly unit: string;
    /** Under the least the farm wants to have of it. */
    readonly belowMinimum: boolean;
    /** In euro for one `unit`, of the newest lot that has one. */
    readonly lastPriceEur: number | null;
    /** In euro. Null when a lot with something in it has no price, for a part is not the value. */
    readonly valueEur: number | null;
}

export interface Stock {
    readonly rows: readonly StockRow[];
    readonly hasMore: boolean;
    /** The farm's own names, when nothing has the name that was said. */
    readonly products?: readonly string[];
    readonly note?: string;
}

const round = (n: number): number => Math.round(n * 100) / 100;

export async function stockOnHand(
    ctx: RequestContext,
    { name, belowMinimum }: { readonly name?: string; readonly belowMinimum?: boolean },
): Promise<Stock> {
    const lots = await listLots(ctx, { take: LOTS + 1 });
    const said = name === undefined ? '' : fold(name);
    const groups = new Map<string, { row: StockRow; value: number; unpriced: boolean }>();
    // Newest first, so the first price met is the last one paid.
    for (const lot of lots.slice(0, LOTS)) {
        if (lot.item.category === 'HARVESTED_PRODUCE') continue;
        if (said !== '' && !fold(lot.item.name).includes(said)) continue;
        const key = `${lot.item.id}|${lot.unit.id}`;
        const before = groups.get(key);
        const price = lot.unitCostAmount;
        groups.set(key, {
            row: {
                id: lot.item.id,
                product: lot.item.name,
                onHand: (before?.row.onHand ?? 0) + lot.quantityOnHand,
                unit: lot.unit.symbol,
                belowMinimum: false,
                lastPriceEur: before?.row.lastPriceEur ?? price,
                valueEur: null,
            },
            value: (before?.value ?? 0) + (price ?? 0) * lot.quantityOnHand,
            unpriced: (before?.unpriced ?? false) || (price === null && lot.quantityOnHand > 0),
        });
    }

    const items = (await listItems(ctx)).filter((item) => item.category !== 'HARVESTED_PRODUCE');
    const least = new Map(items.map((item) => [item.id, item.reorderLevel === null ? null : Number(item.reorderLevel)]));
    const all = [...groups.values()]
        .map(({ row, value, unpriced }): StockRow => {
            const minimum = least.get(row.id) ?? null;
            return {
                ...row,
                onHand: round(row.onHand),
                belowMinimum: minimum !== null && row.onHand < minimum,
                valueEur: unpriced ? null : round(value),
            };
        })
        .filter((row) => !belowMinimum || row.belowMinimum)
        .sort((a, b) => a.product.localeCompare(b.product, 'bg'));

    const hasMore = all.length > PRODUCTS || lots.length > LOTS;
    if (all.length > 0 || said === '') return { rows: all.slice(0, PRODUCTS), hasMore };

    const known = items.filter((item) => fold(item.name).includes(said));
    if (known.length > 0) {
        return {
            rows: [],
            hasMore: false,
            note: `In the catalogue and none of it in the store: ${known.slice(0, 5).map((item) => item.name).join(', ')}.`,
        };
    }
    return {
        rows: [],
        hasMore: false,
        products: items.slice(0, PRODUCTS).map((item) => item.name),
        note: 'No product has that name. If one of `products` is plainly what they meant (a slip or autocorrect), ask about that one; '
            + 'otherwise say that there is none.',
    };
}

/** Letters to change, add or drop between two words, given up on past `most`. */
function apart(a: string, b: string, most: number): number {
    if (Math.abs(a.length - b.length) > most) return most + 1;
    let row = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const next = [i];
        for (let j = 1; j <= b.length; j++) {
            next[j] = Math.min(
                (row[j] as number) + 1,
                (next[j - 1] as number) + 1,
                (row[j - 1] as number) + (a[i - 1] === b[j - 1] ? 0 : 1),
            );
        }
        row = next;
    }
    return row[b.length] as number;
}

/**
 * Whether a product nobody has may be a slip for one the farm has: a phone's
 * autocorrect turned the owner's «Белуре» into «белите» (2026-12-24). One
 * letter off is that product. Two letters off is a question. Anything else is
 * a new product, which a delivery may well be.
 */
export async function productMeant(
    ctx: RequestContext,
    said: string,
): Promise<{ readonly is: string } | { readonly maybe: string } | null> {
    const word = fold(said);
    const names = (await listItems(ctx)).map((item) => item.name);
    if (word.length < 5 || names.some((name) => fold(name).includes(word) || word.includes(fold(name)))) return null;
    const near = names
        .map((name) => ({ name, by: apart(word, fold(name), 2) }))
        .filter(({ by }) => by <= 2)
        .sort((a, b) => a.by - b.by);
    const [first, second] = near;
    if (first === undefined || first.by === second?.by) return null;
    return first.by === 1 ? { is: first.name } : { maybe: first.name };
}
