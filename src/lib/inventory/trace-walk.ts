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
 *     distance, built on it.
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

export type TraceTruncationReason = 'DEPTH' | 'WIDTH';

export interface TraceDirectionCompleteness {
    /** `COMPLETE`: every reachable lot in this direction was read. `TRUNCATED`: at least one bound cut the walk. */
    status: 'COMPLETE' | 'TRUNCATED';
    /** Empty when `COMPLETE`; each bound that cut the walk, once, in the order `DEPTH`, `WIDTH`. */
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
    let widthCut = false;

    let frontier = [input.rootId];
    let depth = 0;
    for (; depth < maxDepth && frontier.length; depth++) {
        const { used, cut } = takeOnePast(await input.readLevel(frontier, cap + 1), cap);
        if (cut) widthCut = true;
        const next: string[] = [];
        for (const l of used) {
            links.push(l);
            const id = input.neighbourOf(l);
            if (!visited.has(id)) {
                visited.add(id);
                depthById.set(id, depth + 1);
                reached.push(id);
                next.push(id);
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
        completeness: { status: reasons.length ? 'TRUNCATED' : 'COMPLETE', reasons },
        probes,
    };
}
