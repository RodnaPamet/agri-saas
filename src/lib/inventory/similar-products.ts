/**
 * Which products of the farm look like a name being typed.
 *
 * «Нова доставка» can create a product on the spot, which makes it easy to end
 * up with «Амониева селитра» twice and its stock split over two rows. The
 * form asks this first and offers what the farm already has.
 */

/** Letters and digits only, one space between words, any case. */
function plain(name: string): string {
    return name
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

/** Every two neighbouring characters, words run together. */
function pairs(name: string): string[] {
    const text = name.replace(/ /g, '');
    return Array.from({ length: Math.max(0, text.length - 1) }, (_, i) => text.slice(i, i + 2));
}

/** 0…1: the share of character pairs two names have in common (Dice). */
function likeness(a: string, b: string): number {
    const left = pairs(a);
    const right = pairs(b);
    if (left.length === 0 || right.length === 0) return 0;
    const unused = [...right];
    let shared = 0;
    for (const pair of left) {
        const at = unused.indexOf(pair);
        if (at === -1) continue;
        unused.splice(at, 1);
        shared += 1;
    }
    return (2 * shared) / (left.length + right.length);
}

/** Below this two names merely share an ending («…ева селитра»). */
const LOOKS_ALIKE = 0.6;
/** Two letters match half the list, so a shorter name only matches itself. */
const ENOUGH_TO_JUDGE = 3;

/** One name written two ways: case, spacing and punctuation do not count. */
export function sameProductName(a: string, b: string): boolean {
    const left = plain(a);
    return left !== '' && left === plain(b);
}

export function similarProducts<T extends { name: string }>(typed: string, items: readonly T[], limit = 3): T[] {
    const wanted = plain(typed);
    if (wanted === '') return [];
    return items
        .map((item) => {
            const name = plain(item.name);
            if (name === wanted) return { item, score: 2 };
            if (wanted.length < ENOUGH_TO_JUDGE) return { item, score: 0 };
            const contains = name.includes(wanted) || (name.length >= ENOUGH_TO_JUDGE && wanted.includes(name));
            return { item, score: contains ? 1 : likeness(name, wanted) };
        })
        .filter((match) => match.score >= LOOKS_ALIKE)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((match) => match.item);
}
