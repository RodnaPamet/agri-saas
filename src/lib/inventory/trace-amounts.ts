/**
 * How much of one lot is in another, over every path (#4038). Pure.
 *
 * Two kinds of link are two kinds of statement:
 *   - a blend (MERGE) is MATTER: 30 t of 100 t is 0.3 of the blend, and over two
 *     blends the shares multiply, and over two paths they add up;
 *   - a harvest's input (DERIVATION) is not: a seed is no part of the grain by
 *     weight. What can be said is that the whole harvest was grown with it.
 *
 * So a share is always of the lot at the LOWER end: "0.3 of this blend is from
 * harvests grown with that seed". A harvest reached over two of its inputs is
 * counted once.
 *
 * Null is "not known": a blend from before its amounts were kept, or a graph that
 * cannot be put in order. Never 0, and never a guess.
 */
export interface AmountLink {
    parentLotId: string;
    childLotId: string;
    type: string;
    /** What went over a MERGE link, in the child's unit. */
    quantity: number | null;
}

export interface LotShare {
    /** 0 to 1, or null when it cannot be known. */
    share: number | null;
    /** Some path runs over a harvest: "grown with", and not "made of". */
    overHarvest: boolean;
}

/** Work beyond this is not done, and every share is then unknown: a recall is waiting. */
const MOST_STEPS = 5_000_000;

const round = (share: number) => Math.min(1, Math.round(share * 1e4) / 1e4);
const plus = (a: number | null | undefined, b: number | null) => (a === null || b === null ? null : (a ?? 0) + b);

function by(links: readonly AmountLink[], end: 'parentLotId' | 'childLotId'): Map<string, AmountLink[]> {
    const map = new Map<string, AmountLink[]>();
    for (const link of links) {
        const held = map.get(link[end]);
        if (held) held.push(link);
        else map.set(link[end], [link]);
    }
    return map;
}

/**
 * All that ever went into each blend: what was received into it, or its sources
 * when those are more. Without a receipt it is not known, because a walk may hold
 * only some of its sources.
 */
function wholes(links: readonly AmountLink[], received: ReadonlyMap<string, number>): Map<string, number> {
    const sums = new Map<string, number>();
    for (const { childLotId, quantity, type } of links) {
        if (type === 'MERGE' && (received.get(childLotId) ?? 0) > 0) sums.set(childLotId, (sums.get(childLotId) ?? 0) + (quantity ?? 0));
    }
    return new Map([...sums].map(([id, sum]) => [id, Math.max(sum, received.get(id)!)]));
}

/** Every lot after all the lots its links come from. One in a circle is left out. */
function inOrder(root: string, links: readonly AmountLink[], from: 'parentLotId' | 'childLotId', to: 'parentLotId' | 'childLotId'): string[] {
    const waits = new Map<string, number>();
    for (const link of links) waits.set(link[to], (waits.get(link[to]) ?? 0) + 1);
    const out = by(links, from);
    const order: string[] = [];
    const ready = (waits.get(root) ?? 0) === 0 ? [root] : [];
    while (ready.length > 0) {
        const id = ready.pop()!;
        order.push(id);
        for (const link of out.get(id) ?? []) {
            const left = waits.get(link[to])! - 1;
            waits.set(link[to], left);
            if (left === 0) ready.push(link[to]);
        }
    }
    return order;
}

/** Below the root: how much of each lot has the root in it. `links`: those of the walk down. */
export function sharesBelow(root: string, links: readonly AmountLink[], received: ReadonlyMap<string, number>): Map<string, LotShare> {
    const whole = wholes(links, received);
    const sources = by(links, 'childLotId');
    const shares = new Map<string, LotShare>([[root, { share: 1, overHarvest: false }]]);
    for (const id of inOrder(root, links, 'parentLotId', 'childLotId')) {
        if (id === root) continue;
        const into = sources.get(id) ?? [];
        if (into.some(({ type }) => type === 'DERIVATION')) {
            shares.set(id, { share: 1, overHarvest: true });
            continue;
        }
        let share: number | null | undefined;
        for (const { parentLotId, quantity } of into) {
            const [of, total] = [shares.get(parentLotId)?.share ?? null, whole.get(id) ?? null];
            share = plus(share, of === null || quantity === null || total === null ? null : (of * quantity) / total);
        }
        shares.set(id, { share: share ?? null, overHarvest: into.some(({ parentLotId }) => shares.get(parentLotId)?.overHarvest === true) });
    }
    return finish(root, shares, links.map((link) => link.childLotId));
}

/** Above the root: how much of the root is from, or was grown with, each lot. `links`: those of the walk up. */
export function sharesAbove(root: string, links: readonly AmountLink[], received: ReadonlyMap<string, number>): Map<string, LotShare> {
    const whole = wholes(links, received);
    const sources = by(links, 'childLotId');
    const lots = links.map((link) => link.parentLotId);
    // What of the root each lot physically is, by blends alone.
    const part = new Map<string, number | null>([[root, 1]]);
    const blends = links.filter(({ type }) => type !== 'DERIVATION');
    const order = inOrder(root, reachable(root, blends), 'childLotId', 'parentLotId');
    for (const id of order) {
        const own = part.get(id);
        if (own === undefined) continue;
        for (const { parentLotId, quantity, type } of sources.get(id) ?? []) {
            if (type === 'DERIVATION') continue;
            const total = whole.get(id) ?? null;
            part.set(parentLotId, plus(part.get(parentLotId), own === null || quantity === null || total === null ? null : (own * quantity) / total));
        }
    }
    const shares = new Map<string, LotShare>([...part].map(([id, share]) => [id, { share, overHarvest: false }]));
    // Then each harvest among them, once for every lot anywhere behind it.
    const harvests = [...part].filter(([id]) => (sources.get(id) ?? []).some(({ type }) => type === 'DERIVATION'));
    if (harvests.length * links.length > MOST_STEPS) return new Map(lots.map((id) => [id, { share: null, overHarvest: true }]));
    for (const [harvest, own] of harvests) {
        const seen = new Set([harvest]);
        const next = (sources.get(harvest) ?? []).filter(({ type }) => type === 'DERIVATION').map((link) => link.parentLotId);
        while (next.length > 0) {
            const id = next.pop()!;
            if (seen.has(id)) continue;
            seen.add(id);
            shares.set(id, { share: plus(shares.get(id)?.share, own), overHarvest: true });
            next.push(...(sources.get(id) ?? []).map((link) => link.parentLotId));
        }
    }
    return finish(root, shares, lots);
}

/** Those of `links` that can be reached from the root upwards: the order counts no others. */
function reachable(root: string, links: readonly AmountLink[]): AmountLink[] {
    const sources = by(links, 'childLotId');
    const [seen, kept, next] = [new Set([root]), [] as AmountLink[], [root]];
    while (next.length > 0) {
        for (const link of sources.get(next.pop()!) ?? []) {
            kept.push(link);
            if (!seen.has(link.parentLotId)) {
                seen.add(link.parentLotId);
                next.push(link.parentLotId);
            }
        }
    }
    return kept;
}

function finish(root: string, shares: Map<string, LotShare>, lots: readonly string[]): Map<string, LotShare> {
    const all = new Map(lots.filter((id) => id !== root).map((id) => [id, { share: null, overHarvest: false } as LotShare]));
    for (const [id, { share, overHarvest }] of shares) if (id !== root) all.set(id, { share: share === null ? null : round(share), overHarvest });
    return all;
}
