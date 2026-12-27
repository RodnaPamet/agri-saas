/**
 * The register's product names under the field one is being typed in (owner,
 * 2026-12-27: from the third letter, changing with every next one). Names and
 * numbers only: no dose and no period is offered.
 */
import { productKey } from './register-check';

export interface RegisterProduct {
    readonly name: string;
    /** «01234-ПРЗ-1», without its day. */
    readonly number: string;
}

export const HINTS_FROM = 3;
const MOST = 8;

/** Those that begin with what is typed, then those with a word that does, then those that hold it. */
export function hintsFor(typed: string, products: readonly RegisterProduct[]): RegisterProduct[] {
    const key = productKey(typed);
    if (key.length < HINTS_FROM) return [];
    const rank = ({ name }: RegisterProduct) => {
        if (productKey(name).startsWith(key)) return 0;
        if (name.split(/\s+/).some((_, i, words) => productKey(words.slice(i).join(' ')).startsWith(key))) return 1;
        return productKey(name).includes(key) ? 2 : 3;
    };
    return products
        .map((product) => ({ product, at: rank(product) }))
        .filter(({ at }) => at < 3)
        .sort((a, b) => a.at - b.at || a.product.name.localeCompare(b.product.name, 'bg'))
        .slice(0, MOST)
        .map(({ product }) => product);
}
