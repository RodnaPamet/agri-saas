/**
 * The lot-trace walk, with honest bounds.
 *
 * `traceLot` walks the lot genealogy breadth-first in each direction. The
 * walk has two bounds, and this module is where both are OBSERVED rather
 * than assumed:
 *
 *   - **width** — a level read uses at most `TRACE_LEVEL_LINK_CAP` links.
 *     It is issued with one more (`take: cap + 1`) in link-id order, so a
 *     cut level is a fact the walk holds (`WIDTH`) and the links it keeps
 *     are the same ones every time.
 *   - **depth** — the walk follows at most `TRACE_MAX_DEPTH` levels. When it
 *     stops there with lots still on its frontier, it asks ONE batched
 *     question: does any frontier lot have a neighbour outside the visited
 *     set? Only a yes is `DEPTH`. A frontier whose neighbours were all
 *     visited already is not a hidden continuation, and stays `COMPLETE`.
 *
 * `COMPLETE` means: every lot reachable from the root through recorded,
 * in-scope links was read. It is a statement about LOTS. At the depth bound
 * the probe answers whether a lot is missing; the links between the final
 * frontier and lots already visited are not read and so are not listed in
 * `links` (the walk's edges are exactly what it read, as before).
 *
 * Two named operations live here, both pure and both I/O-free so a test can
 * drive them over an in-memory graph:
 *   - `takeOnePast` — a bounded read with a one-past probe and a named cut;
 *   - `walkBounded` — frontier-minus-visited reachability with per-node
 *     distance and a parent pointer, built on it.
 *
 * The parent pointer (A2 of docs/reasoning/ROADMAP.md) is the link that
 * reached a lot at its first visit. Every link that reaches a lot in the
 * level where it is first visited starts at a lot one level nearer the root,
 * so any of them is a shortest parent; the walk keeps the one with the
 * LOWEST link id, so the pointer does not depend on the order a level read
 * happened to return its rows. Following pointers back to the root gives ONE
 * path — a witness that the lot is reachable, never a claim that no other
 * path exists. It costs no read: the links are the ones the level already
 * returned. Under a WIDTH cut the pointer is chosen among the links USED.
 *
 * Query shape: one level read per level, exactly as before, plus at most one
 * probe per direction and only when the depth bound is reached with a
 * non-empty frontier. A graph that touches neither bound costs the same reads
 * it always did.
 *
 * @module inventory/trace-walk
 */

/** Levels the walk follows in each direction. Unchanged since the walk was written. */
export const TRACE_MAX_DEPTH = 12;

/** Links the walk USES from one level read; it reads one more to see a cut. */
export const TRACE_LEVEL_LINK_CAP = 500;

/**
 * `DEPTH` and `WIDTH` are the walk's own bounds. `DERIVATION` is added by
 * `traceLot`: a harvest reached upstream had more input lots than one harvest
 * links, so the links this walk follows were already short. So is `MISSING_LOT`:
 * a lot was reached whose own record was not found.
 */
export type TraceTruncationReason = 'DEPTH' | 'WIDTH' | 'DERIVATION' | 'MISSING_LOT';

export interface TraceDirectionCompleteness {
    /** `COMPLETE`: every reachable lot in this direction was read. `TRUNCATED`: at least one bound cut the walk. */
    status: 'COMPLETE' | 'TRUNCATED';
    /** Empty when `COMPLETE`; each cut, once, in the order `DEPTH`, `WIDTH`, `DERIVATION`, `MISSING_LOT`. */
    reasons: TraceTruncationReason[];
}

/**
 * A bounded read, made honest: `rows` was read with `take: cap + 1`; at most
 * `cap` are used, and `cut` says whether a row past the cap came back.
 */
export function takeOnePast<T>(rows: readonly T[], cap: number): { used: T[]; cut: boolean } {
    if (rows.length > cap) return { used: rows.slice(0, cap), cut: true };
    return { used: [...rows], cut: false };
}

export interface WalkLink {
    /** The link's id. Breaks ties between shortest parents; a link without one keeps first-read order. */
    id?: string;
    parentLotId: string;
    childLotId: string;
    type: string;
}

export interface WalkBoundedInput<L extends WalkLink> {
    rootId: string;
    /** One level read: every link touching `frontier` in this direction, in a fixed order, at most `take`. */
    readLevel: (frontier: string[], take: number) => Promise<L[]>;
    /** The lot a link leads to, in this direction. */
    neighbourOf: (link: L) => string;
    /** Does any lot in `frontier` have a neighbour outside `visited`? One batched read. */
    hasUnvisitedNeighbour: (frontier: string[], visited: string[]) => Promise<boolean>;
    maxDepth?: number;
    cap?: number;
}

export interface WalkBoundedResult<L extends WalkLink> {
    /** Every lot reached, root excluded, in first-visit order. */
    reached: string[];
    /** Distance from the root at first visit (root is 0 and is included). */
    depthById: Map<string, number>;
    /** Every link the walk used, in read order. */
    links: L[];
    /**
     * For every lot reached (root excluded), the link that reached it at its
     * first visit: a shortest parent, the lowest link id among those in that
     * level. See the module doc.
     */
    parentLinkById: Map<string, L>;
    completeness: TraceDirectionCompleteness;
    /** How many depth probes were issued (0 or 1). */
    probes: number;
}

export async function walkBounded<L extends WalkLink>(input: WalkBoundedInput<L>): Promise<WalkBoundedResult<L>> {
    const maxDepth = input.maxDepth ?? TRACE_MAX_DEPTH;
    const cap = input.cap ?? TRACE_LEVEL_LINK_CAP;
    const visited = new Set<string>([input.rootId]);
    const depthById = new Map<string, number>([[input.rootId, 0]]);
    const reached: string[] = [];
    const links: L[] = [];
    const parentLinkById = new Map<string, L>();
    let widthCut = false;

    let frontier = [input.rootId];
    let depth = 0;
    for (; depth < maxDepth && frontier.length; depth++) {
        const { used, cut } = takeOnePast(await input.readLevel(frontier, cap + 1), cap);
        if (cut) widthCut = true;
        const next: string[] = [];
        const newThisLevel = new Set<string>();
        for (const l of used) {
            links.push(l);
            const id = input.neighbourOf(l);
            if (!visited.has(id)) {
                visited.add(id);
                depthById.set(id, depth + 1);
                reached.push(id);
                next.push(id);
                newThisLevel.add(id);
                parentLinkById.set(id, l);
            } else if (newThisLevel.has(id)) {
                // Another shortest parent of a lot first visited in this
                // level: keep the lower link id, whatever the read order.
                const held = parentLinkById.get(id)!;
                if (l.id !== undefined && held.id !== undefined && l.id < held.id) parentLinkById.set(id, l);
            }
        }
        frontier = next;
    }

    let depthCut = false;
    let probes = 0;
    if (frontier.length > 0) {
        // The loop stopped at the depth bound, not on an empty frontier.
        probes = 1;
        depthCut = await input.hasUnvisitedNeighbour(frontier, [...visited]);
    }

    const reasons: TraceTruncationReason[] = [];
    if (depthCut) reasons.push('DEPTH');
    if (widthCut) reasons.push('WIDTH');
    return {
        reached,
        depthById,
        links,
        parentLinkById,
        completeness: { status: reasons.length ? 'TRUNCATED' : 'COMPLETE', reasons },
        probes,
    };
}
